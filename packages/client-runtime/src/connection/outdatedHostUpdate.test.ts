import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ExecutionEnvironmentDescriptor,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Socket from "effect/socket/Socket";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { PrimaryConnectionTarget } from "./model.ts";
import { describeOutdatedHost, updateOutdatedHost } from "./outdatedHostUpdate.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-old"),
  label: "Build Mac",
  httpBaseUrl: "https://build.example.test",
  wsBaseUrl: "wss://build.example.test",
});

const descriptor = (protocol: number | undefined, serverVersion: string) =>
  ({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion,
    ...(protocol === undefined ? {} : { orchestrationProtocolVersion: protocol }),
    capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
  }) satisfies ExecutionEnvironmentDescriptor;

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
});
const isRpcRequest = Schema.is(RpcRequest);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeDescriptor = Schema.encodeSync(Schema.fromJsonString(ExecutionEnvironmentDescriptor));

describe("describeOutdatedHost", () => {
  it.effect("discovers a disabled outdated host without opening a normal session", () =>
    Effect.gen(function* () {
      const expected = descriptor(undefined, "0.0.45");
      const result = yield* describeOutdatedHost(TARGET.environmentId).pipe(
        Effect.provideService(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            entries: yield* SubscriptionRef.make<
              ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
            >(
              new Map([
                [TARGET.environmentId, { target: TARGET, profile: Option.none(), enabled: false }],
              ]),
            ),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        Effect.provideService(
          ConnectionResolver.ConnectionResolver,
          ConnectionResolver.ConnectionResolver.of({
            prepare: () => Effect.die(new Error("normal sessions reject this protocol")),
            prepareForUpdate: (entry) =>
              Effect.succeed({
                descriptor: expected,
                prepared: {
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: TARGET.httpBaseUrl,
                  socketUrl: "wss://build.example.test/ws",
                  httpAuthorization: null,
                  target: TARGET,
                },
              }),
          }),
        ),
      );
      expect(result).toEqual(expected);
    }),
  );
});

type Listener = (event: { readonly type: string; readonly data?: unknown }) => void;

class OutdatedHostSocket {
  static readonly OPEN = 1;
  readyState = 0;
  readonly requests: Array<typeof RpcRequest.Type> = [];
  private readonly listeners = new Map<string, Set<Listener>>();

  readonly url: string;
  private readonly onUpdate: () => void;
  private readonly respondProgress:
    | ((message: typeof RpcRequest.Type) => ReadonlyArray<unknown>)
    | undefined;

  constructor(
    url: string,
    onUpdate: () => void,
    respondProgress?: (message: typeof RpcRequest.Type) => ReadonlyArray<unknown>,
  ) {
    this.url = url;
    this.onUpdate = onUpdate;
    this.respondProgress = respondProgress;
    queueMicrotask(() => {
      this.readyState = OutdatedHostSocket.OPEN;
      this.emit({ type: "open" });
    });
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    const message = decodeJson(data);
    if (!isRpcRequest(message)) return;
    this.requests.push(message);
    if (message.tag === WS_METHODS.serverUpdateServerWithProgress) {
      if (this.respondProgress) {
        const chunks = this.respondProgress(message);
        queueMicrotask(() => {
          this.emit({
            type: "message",
            data: encodeJson({
              _tag: "Chunk",
              requestId: message.id,
              values: chunks,
            }),
          });
          this.emit({
            type: "message",
            data: encodeJson({
              _tag: "Exit",
              requestId: message.id,
              exit: { _tag: "Success", value: null },
            }),
          });
        });
        return;
      }
      this.onUpdate();
      queueMicrotask(() =>
        this.emit({
          type: "message",
          data: encodeJson({
            _tag: "Chunk",
            requestId: message.id,
            values: [{ type: "progress", stage: "downloading" }],
          }),
        }),
      );
      return;
    }
    if (message.tag !== WS_METHODS.serverUpdateServer) return;
    this.onUpdate();
    queueMicrotask(() =>
      this.emit({
        type: "message",
        data: encodeJson({
          _tag: "Exit",
          requestId: message.id,
          exit: {
            _tag: "Success",
            value: { targetVersion: "0.0.46", method: "boot-service", updateId: "update-1" },
          },
        }),
      }),
    );
  }

  close() {
    this.readyState = 3;
    this.emit({ type: "close", code: 1006 });
  }

  private emit(event: { readonly type: string; readonly data?: unknown; readonly code?: number }) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
  }
}

describe("updateOutdatedHost", () => {
  it.effect("updates a protocol-1 host over a bare socket, then switches it back on", () =>
    Effect.gen(function* () {
      const blocked = orchestrationProtocolCompatibilityError(descriptor(undefined, "0.0.45"));
      expect(blocked).toMatchObject({ serverUpdateRequired: true });

      const sockets: Array<OutdatedHostSocket> = [];
      let served: ExecutionEnvironmentDescriptor = descriptor(undefined, "0.0.45");
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [
            TARGET.environmentId,
            {
              target: TARGET,
              profile: Option.none(),
              enabled: false,
              unsupportedReason: blocked?.message ?? "",
              serverUpdateRequired: true,
            },
          ],
        ]),
      );
      const calls: Array<string> = [];
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        setCompatibility: (_environmentId: EnvironmentId, error: unknown) =>
          Effect.sync(() => calls.push(`compatibility:${error === null ? "clear" : "block"}`)),
        setEnabled: (_environmentId: EnvironmentId, enabled: boolean) =>
          Effect.sync(() => calls.push(`enabled:${enabled}`)),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const resolver = ConnectionResolver.ConnectionResolver.of({
        prepare: () => Effect.die(new Error("The update must bypass the protocol gate.")),
        prepareForUpdate: () =>
          Effect.sync(() => served).pipe(
            Effect.map((current) => ({
              descriptor: current,
              prepared: {
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                socketUrl: "wss://build.example.test/ws?wsTicket=ticket",
                httpAuthorization: null,
                target: TARGET,
              },
            })),
          ),
      });
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(request, new Response(encodeDescriptor(served))),
        ),
      );

      const result = yield* updateOutdatedHost(
        TARGET.environmentId,
        { targetVersion: "0.0.46" },
        () => Effect.void,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
            Layer.succeed(ConnectionResolver.ConnectionResolver, resolver),
            Layer.succeed(
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                state: yield* SubscriptionRef.make(
                  RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                ),
                refresh: Effect.void,
              }),
            ),
            Layer.succeed(HttpClient.HttpClient, httpClient),
            Layer.succeed(Socket.WebSocketConstructor, (url) => {
              const socket = new OutdatedHostSocket(url, () => {
                served = descriptor(ORCHESTRATION_PROTOCOL_VERSION, "0.0.46");
              });
              sockets.push(socket);
              return socket as unknown as globalThis.WebSocket;
            }),
          ),
        ),
      );

      expect(sockets[0]?.url).not.toContain("orchestrationProtocol");
      expect(sockets[0]?.requests.map((request) => request.tag)).toEqual([
        WS_METHODS.serverUpdateServer,
      ]);
      expect(result.targetVersion).toBe("0.0.46");
      expect(calls).toEqual(["compatibility:clear", "enabled:true"]);
    }),
  );

  it.effect("refuses a host that cannot update itself without opening a socket", () =>
    Effect.gen(function* () {
      const manual = {
        ...descriptor(undefined, "0.0.45"),
        capabilities: { repositoryIdentity: true },
      };
      let opened = false;
      const error = yield* Effect.flip(
        updateOutdatedHost(TARGET.environmentId, { targetVersion: "0.0.46" }, () => Effect.void),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              EnvironmentRegistry.EnvironmentRegistry.of({
                entries: yield* SubscriptionRef.make<
                  ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
                >(
                  new Map([
                    [
                      TARGET.environmentId,
                      { target: TARGET, profile: Option.none(), enabled: false },
                    ],
                  ]),
                ),
              } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            ),
            Layer.succeed(
              ConnectionResolver.ConnectionResolver,
              ConnectionResolver.ConnectionResolver.of({
                prepare: () => Effect.die(new Error("unused")),
                prepareForUpdate: () =>
                  Effect.succeed({
                    descriptor: manual,
                    prepared: {
                      environmentId: TARGET.environmentId,
                      label: TARGET.label,
                      httpBaseUrl: TARGET.httpBaseUrl,
                      socketUrl: "wss://build.example.test/ws",
                      httpAuthorization: null,
                      target: TARGET,
                    },
                  }),
              }),
            ),
            Layer.succeed(
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                state: yield* SubscriptionRef.make(
                  RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                ),
                refresh: Effect.void,
              }),
            ),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die(new Error("unused"))),
            ),
            Layer.succeed(Socket.WebSocketConstructor, () => {
              opened = true;
              throw new Error("unused");
            }),
          ),
        ),
      );
      expect(error).toMatchObject({ _tag: "OutdatedHostUpdateError" });
      expect(opened).toBe(false);
    }),
  );

  it.effect("resumes an outdated host update after progress transport loss", () =>
    Effect.gen(function* () {
      const blocked = orchestrationProtocolCompatibilityError(descriptor(undefined, "0.0.45"));
      expect(blocked).toMatchObject({ serverUpdateRequired: true });

      const sockets: Array<OutdatedHostSocket> = [];
      let served: ExecutionEnvironmentDescriptor = {
        ...descriptor(undefined, "0.0.45"),
        capabilities: {
          repositoryIdentity: true,
          serverSelfUpdate: "boot-service",
          serverSelfUpdateProgress: true,
        },
      };
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [
            TARGET.environmentId,
            {
              target: TARGET,
              profile: Option.none(),
              enabled: false,
              unsupportedReason: blocked?.message ?? "",
              serverUpdateRequired: true,
            },
          ],
        ]),
      );
      const calls: Array<string> = [];
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        setCompatibility: (_environmentId: EnvironmentId, error: unknown) =>
          Effect.sync(() => calls.push(`compatibility:${error === null ? "clear" : "block"}`)),
        setEnabled: (_environmentId: EnvironmentId, enabled: boolean) =>
          Effect.sync(() => calls.push(`enabled:${enabled}`)),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const resolver = ConnectionResolver.ConnectionResolver.of({
        prepare: () => Effect.die(new Error("The update must bypass the protocol gate.")),
        prepareForUpdate: () =>
          Effect.sync(() => served).pipe(
            Effect.map((current) => ({
              descriptor: current,
              prepared: {
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                socketUrl: "wss://build.example.test/ws?wsTicket=ticket",
                httpAuthorization: null,
                target: TARGET,
              },
            })),
          ),
      });
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(request, new Response(encodeDescriptor(served))),
        ),
      );

      const stages: Array<string> = [];
      const result = yield* updateOutdatedHost(
        TARGET.environmentId,
        { targetVersion: "0.0.46" },
        (stage) =>
          Effect.sync(() => {
            stages.push(stage);
            // Lose the transport only after the consumer has observed progress.
            if (stage === "downloading") sockets[0]?.close();
          }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
            Layer.succeed(ConnectionResolver.ConnectionResolver, resolver),
            Layer.succeed(
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                state: yield* SubscriptionRef.make(
                  RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                ),
                refresh: Effect.void,
              }),
            ),
            Layer.succeed(HttpClient.HttpClient, httpClient),
            Layer.succeed(Socket.WebSocketConstructor, (url) => {
              const socket = new OutdatedHostSocket(url, () => {
                served = descriptor(ORCHESTRATION_PROTOCOL_VERSION, "0.0.46");
              });
              sockets.push(socket);
              return socket as unknown as globalThis.WebSocket;
            }),
          ),
        ),
      );

      expect(sockets[0]?.url).not.toContain("orchestrationProtocol");
      expect(sockets[0]?.requests.map((request) => request.tag)).toEqual([
        WS_METHODS.serverUpdateServerWithProgress,
      ]);
      expect(stages).toEqual(["downloading", "resuming"]);
      expect(result.targetVersion).toBe("0.0.46");
      expect(calls).toEqual(["compatibility:clear", "enabled:true"]);
    }),
  );

  it.effect(
    "returns deferred when-idle desktop results without polling for restart and strips restartPolicy for older hosts",
    () =>
      Effect.gen(function* () {
        const requests: Array<{ readonly tag: string; readonly payload: unknown }> = [];
        const baseCapabilities = {
          repositoryIdentity: true,
          serverSelfUpdate: "desktop-managed" as const,
          desktopAppUpdate: true,
          serverSelfUpdateProgress: true,
        };
        const deferredEnv = yield* Effect.gen(function* () {
          const capabilities = {
            ...baseCapabilities,
            serverSelfUpdateIdleRestart: true,
          };
          const served: ExecutionEnvironmentDescriptor = {
            ...descriptor(1, "0.0.45"),
            capabilities,
          };
          const calls: Array<string> = [];
          const registry = EnvironmentRegistry.EnvironmentRegistry.of({
            entries: yield* SubscriptionRef.make<
              ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
            >(
              new Map([
                [
                  TARGET.environmentId,
                  {
                    target: TARGET,
                    profile: Option.none(),
                    enabled: false,
                    unsupportedReason: "Update required.",
                    serverUpdateRequired: true,
                  },
                ],
              ]),
            ),
            setCompatibility: () => Effect.sync(() => calls.push("compatibility")),
            setEnabled: () => Effect.sync(() => calls.push("enabled")),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const resolver = ConnectionResolver.ConnectionResolver.of({
            prepare: () => Effect.die(new Error("bypass")),
            prepareForUpdate: () =>
              Effect.succeed({
                descriptor: served,
                prepared: {
                  environmentId: TARGET.environmentId,
                  label: TARGET.label,
                  httpBaseUrl: TARGET.httpBaseUrl,
                  socketUrl: "wss://build.example.test/ws?wsTicket=ticket",
                  httpAuthorization: null,
                  target: TARGET,
                },
              }),
          });
          let polls = 0;
          const httpClient = HttpClient.make((request) =>
            Effect.sync(() => {
              polls += 1;
              return HttpClientResponse.fromWeb(request, new Response(encodeDescriptor(served)));
            }),
          );
          return {
            calls,
            getPolls: () => polls,
            layer: Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
              Layer.succeed(ConnectionResolver.ConnectionResolver, resolver),
              Layer.succeed(
                RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
                RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                  state: yield* SubscriptionRef.make(
                    RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                  ),
                  refresh: Effect.void,
                }),
              ),
              Layer.succeed(HttpClient.HttpClient, httpClient),
              Layer.succeed(Socket.WebSocketConstructor, (url) => {
                return new OutdatedHostSocket(
                  url,
                  () => undefined,
                  (message) => {
                    requests.push({ tag: message.tag, payload: message.payload });
                    return [
                      { type: "progress", stage: "downloading" },
                      { type: "progress", stage: "waiting-for-idle" },
                      {
                        type: "complete",
                        result: {
                          targetVersion: "0.0.46",
                          method: "desktop-app",
                          deferred: true,
                          activeTaskCount: 2,
                        },
                      },
                    ];
                  },
                ) as unknown as globalThis.WebSocket;
              }),
            ),
          };
        });

        const stages: Array<string> = [];
        const deferredResult = yield* updateOutdatedHost(
          TARGET.environmentId,
          { targetVersion: "0.0.46", restartPolicy: "when-idle" },
          (stage) => Effect.sync(() => stages.push(stage)),
        ).pipe(Effect.provide(deferredEnv.layer));

        expect(deferredResult).toEqual({
          targetVersion: "0.0.46",
          method: "desktop-app",
          deferred: true,
          activeTaskCount: 2,
        });
        expect(stages).toEqual(["downloading", "waiting-for-idle"]);
        expect(deferredEnv.getPolls()).toBe(0);
        expect(deferredEnv.calls).toEqual([]);
        expect(requests[0]?.payload).toEqual({
          targetVersion: "0.0.46",
          restartPolicy: "when-idle",
        });

        let legacyServed: ExecutionEnvironmentDescriptor = {
          ...descriptor(1, "0.0.45"),
          capabilities: baseCapabilities,
        };
        const legacyRequests: Array<unknown> = [];
        const legacyLayer = Layer.mergeAll(
          Layer.succeed(
            EnvironmentRegistry.EnvironmentRegistry,
            EnvironmentRegistry.EnvironmentRegistry.of({
              entries: yield* SubscriptionRef.make<
                ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
              >(
                new Map([
                  [
                    TARGET.environmentId,
                    {
                      target: TARGET,
                      profile: Option.none(),
                      enabled: false,
                      unsupportedReason: "Update required.",
                      serverUpdateRequired: true,
                    },
                  ],
                ]),
              ),
              setCompatibility: () => Effect.void,
              setEnabled: () => Effect.void,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          ),
          Layer.succeed(
            ConnectionResolver.ConnectionResolver,
            ConnectionResolver.ConnectionResolver.of({
              prepare: () => Effect.die(new Error("bypass")),
              prepareForUpdate: () =>
                Effect.succeed({
                  descriptor: legacyServed,
                  prepared: {
                    environmentId: TARGET.environmentId,
                    label: TARGET.label,
                    httpBaseUrl: TARGET.httpBaseUrl,
                    socketUrl: "wss://build.example.test/ws?wsTicket=ticket",
                    httpAuthorization: null,
                    target: TARGET,
                  },
                }),
            }),
          ),
          Layer.succeed(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state: yield* SubscriptionRef.make(
                RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
              ),
              refresh: Effect.void,
            }),
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() =>
                HttpClientResponse.fromWeb(request, new Response(encodeDescriptor(legacyServed))),
              ),
            ),
          ),
          Layer.succeed(Socket.WebSocketConstructor, (url) => {
            return new OutdatedHostSocket(
              url,
              () => undefined,
              (message) => {
                legacyRequests.push(message.payload);
                legacyServed = descriptor(ORCHESTRATION_PROTOCOL_VERSION, "0.0.46");
                return [
                  {
                    type: "complete",
                    result: { targetVersion: "0.0.46", method: "desktop-app" },
                  },
                ];
              },
            ) as unknown as globalThis.WebSocket;
          }),
        );
        yield* updateOutdatedHost(
          TARGET.environmentId,
          { targetVersion: "0.0.46", restartPolicy: "when-idle" },
          () => Effect.void,
        ).pipe(Effect.provide(legacyLayer));
        expect(legacyRequests).toEqual([{ targetVersion: "0.0.46" }]);
      }),
  );
});
