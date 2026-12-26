// @effect-diagnostics nodeBuiltinImport:off -- ws 需要 Node HTTP 服务处理连接升级。
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { HUB_MESSAGE_MAX_ATTACHMENT_BYTES } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { makeApnsSender, type ApnsConfig, type ApnsSender, type PushNotice } from "./apns.ts";
import { HUB_REALTIME_CHANNEL, HubBroker, HubRealtimeNotice } from "./broker.ts";
import { getCompressionStats } from "./compression.ts";
import { createHttpHandler } from "./http.ts";
import { createHubMetrics, isMetricsRequestAuthorized } from "./metrics.ts";
import { ensureConcurrentIndexes, migrate } from "./migrations.ts";
import { makeSessionAuth } from "./sessionAuth.ts";
import { hubPeerOrigin, type HubPeerConfig } from "./peerRelay.ts";
import * as HubStore from "./store.ts";
import { makeStreamFanout, type FanoutFrame } from "./streamFanout.ts";
import { attachWebSockets } from "./ws.ts";

const decodeRealtimeNotice = Schema.decodeUnknownOption(Schema.fromJsonString(HubRealtimeNotice));

interface HubConfig {
  readonly databaseUrl: string;
  /** 每个实例的数据库连接上限，LISTEN 会长期占用其中两条。 */
  readonly databasePoolMax?: number;
  readonly inviteCode?: string;
  readonly allowDevAuth?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly avatarsDir?: string;
  readonly headlessRuntimeArchivePath?: string;
  readonly publicHubBaseUrl?: string;
  readonly apns?: ApnsConfig;
  readonly apnsSender?: ApnsSender;
  readonly peer?: HubPeerConfig;
  readonly wsHeartbeatIntervalMs?: number;
}

export const HUB_DATABASE_POOL_MAX_DEFAULT = 20;
const HUB_REALTIME_LANES = 8;
const HUB_MAX_PENDING_LOCAL_FRAMES = 4096;
const laneIndex = (key: string) => {
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (Math.imul(hash, 31) + key.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % HUB_REALTIME_LANES;
};

export async function startHubServer(config: HubConfig) {
  const peer = config.peer;
  if (peer) {
    hubPeerOrigin(peer.host, config.port ?? 0);
    if (!peer.token.trim()) throw new Error("Hub 实例间中继凭据不能为空");
  }
  const runtime = ManagedRuntime.make(
    Layer.merge(
      PgClient.layer({
        url: Redacted.make(config.databaseUrl),
        maxConnections: config.databasePoolMax ?? HUB_DATABASE_POOL_MAX_DEFAULT,
        // A binary bytea DataRow includes framing in addition to the attachment itself.
        maxMessageSize: HUB_MESSAGE_MAX_ATTACHMENT_BYTES + 1024,
        transformResultNames: (name) =>
          name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        transformJson: false,
      }),
      NodeServices.layer,
    ),
  );
  const broker = new HubBroker();
  const streamFanout = peer && makeStreamFanout(peer.token);
  const localRoomFrames = streamFanout
    ? undefined
    : (() => {
        const prefix = NodeCrypto.randomUUID();
        let nextId = 0;
        const pending = new Map<string, { readonly roomId: string; readonly frame: FanoutFrame }>();
        return {
          enqueue(roomId: string, frame: FanoutFrame) {
            if (pending.size >= HUB_MAX_PENDING_LOCAL_FRAMES) {
              const oldest = pending.keys().next().value;
              if (oldest !== undefined) pending.delete(oldest);
            }
            const id = `${prefix}:${++nextId}`;
            pending.set(id, { roomId, frame });
            return id;
          },
          cancel(id: string) {
            pending.delete(id);
          },
          take(id: string) {
            const entry = pending.get(id);
            if (entry) pending.delete(id);
            return entry;
          },
          clear() {
            pending.clear();
          },
        };
      })();
  try {
    await runtime.runPromise(migrate);
    await runtime.runPromise(ensureConcurrentIndexes);
    const store = await runtime.runPromise(HubStore.make(broker, streamFanout, localRoomFrames));
    const sender =
      config.apnsSender ??
      (config.apns &&
        makeApnsSender(
          config.apns,
          undefined,
          config.publicHubBaseUrl
            ? { publicApiBaseUrl: config.publicHubBaseUrl + "/api/hub" }
            : undefined,
        ));
    const pendingPushes = new Set<Promise<void>>();
    const logPushFailure = (error: unknown) => {
      const reason = error instanceof Error ? error.name : typeof error;
      Effect.runSync(Effect.logWarning("Hub APNs 推送失败", { reason }));
    };
    const notify = (userIds: readonly string[], notice: PushNotice) => {
      if (!sender) return;
      const work = runtime
        .runPromise(store.listPushTargetsForUsers(userIds, notice.kind))
        .then((targets) =>
          Promise.allSettled(
            targets.map(async (target) => {
              await sender(target, notice, (deviceId) =>
                runtime.runPromise(
                  store.deletePushDeviceById(deviceId, target.registrationVersion),
                ),
              );
            }),
          ),
        )
        .then((results) => {
          for (const result of results)
            if (result.status === "rejected") logPushFailure(result.reason);
        })
        .catch(logPushFailure)
        .finally(() => pendingPushes.delete(work));
      pendingPushes.add(work);
    };
    const sessionAuth = makeSessionAuth({ store, run: runtime.runPromise });
    const transport = {
      store,
      run: runtime.runPromise,
      push: { configured: sender !== undefined, notify },
      authenticateToken: sessionAuth.authenticateToken,
    };
    const server = NodeHttp.createServer();
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
    let shuttingDown = false;
    let onAllRequestsIdle: (() => void) | null = null;
    const openSockets = new Set<NodeHttp.IncomingMessage["socket"]>();
    const upgradedSockets = new Set<NodeHttp.IncomingMessage["socket"]>();
    const activeSocketRequests = new Map<NodeHttp.IncomingMessage["socket"], number>();
    const notifyIdleIfReady = () => {
      if (activeSocketRequests.size === 0 && onAllRequestsIdle) {
        const notify = onAllRequestsIdle;
        onAllRequestsIdle = null;
        notify();
      }
    };
    const endIdleSockets = () => {
      for (const socket of openSockets) {
        if (
          !upgradedSockets.has(socket) &&
          !activeSocketRequests.has(socket) &&
          !socket.destroyed &&
          socket.writableLength === 0
        ) {
          socket.end();
        }
      }
    };
    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.once("close", () => {
        openSockets.delete(socket);
        upgradedSockets.delete(socket);
        activeSocketRequests.delete(socket);
        notifyIdleIfReady();
      });
    });
    server.on("upgrade", (_req, socket) => {
      upgradedSockets.add(socket as NodeHttp.IncomingMessage["socket"]);
    });
    server.on("request", (req, res) => {
      const socket = req.socket;
      activeSocketRequests.set(socket, (activeSocketRequests.get(socket) ?? 0) + 1);
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        const next = (activeSocketRequests.get(socket) ?? 1) - 1;
        if (next <= 0) {
          activeSocketRequests.delete(socket);
          if (shuttingDown && !socket.destroyed && !upgradedSockets.has(socket)) {
            socket.end();
          }
          notifyIdleIfReady();
        } else {
          activeSocketRequests.set(socket, next);
        }
      };
      res.once("finish", release);
      res.once("close", release);
    });
    const {
      sockets,
      nodes,
      drain,
      disconnectSession,
      setSessionNotificationsReady,
      stopHeartbeat,
      closePeerRelays,
      getWsStats,
    } = attachWebSockets(
      server,
      transport,
      broker,
      peer && {
        token: peer.token,
        origin: () => {
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Hub 尚未监听 IP 端口");
          return hubPeerOrigin(peer.host, address.port);
        },
      },
      config.wsHeartbeatIntervalMs === undefined
        ? undefined
        : { heartbeatIntervalMs: config.wsHeartbeatIntervalMs },
    );
    // 实时通知按房间（或电脑、成员）分片并行处理：同一房间保持顺序，不同房间互不阻塞。
    // 分片加密帧按到达顺序拼装；流式片段立即扇出，其余房间帧排入同房间通道以免抢跑新消息。
    type LaneNotice =
      | HubRealtimeNotice
      | { readonly type: "room.frame"; readonly roomId: string; readonly frame: FanoutFrame };
    const handleNotice = (notice: LaneNotice) => {
      switch (notice.type) {
        case "message":
          return store
            .deliverRealtime(notice)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  nodes.notifyRoomMessage(notice.roomId, notice.seq, notice.taskNodeId),
                ),
              ),
            );
        case "joined":
          return store.deliverRealtime(notice);
        case "presence":
          return store.deliverPresence(notice);
        case "memory":
          return store
            .deliverMemoryUpdate(notice)
            .pipe(
              Effect.tap((memory) =>
                notice.scope === "owner"
                  ? nodes.notifyOwnerMemory(notice.scopeId, memory)
                  : nodes.notifyRoomMemory(notice.scopeId, memory),
              ),
            );
        case "memory.request":
          return store.deliverMemoryRequest(notice);
        case "prefs":
          return store.deliverRoomPrefs(notice);
        case "outreach":
          return store
            .deliverOutreach(notice)
            .pipe(Effect.andThen(nodes.notifyOwnerOutreach(notice.userId, notice.outreachId)));
        case "custody":
          return store.deliverCustody(notice);
        case "approval":
          return store.deliverApproval(notice);
        case "room.membershipRemoved":
          return store
            .deliverRoomMemberRemoval(notice)
            .pipe(Effect.andThen(nodes.revokeRoomMemory(notice.roomId)));
        case "node.connected":
          return nodes.disconnectSuperseded(notice.nodeId);
        case "room.frame":
          return store.deliverRoomFrame(notice.roomId, notice.frame);
        default:
          return Effect.void;
      }
    };
    const laneKey = (notice: HubRealtimeNotice) =>
      notice.type === "memory"
        ? notice.scopeId
        : notice.type === "message" ||
            notice.type === "joined" ||
            notice.type === "room.membershipRemoved" ||
            notice.type === "memory.request"
          ? notice.roomId
          : notice.type === "presence" ||
              notice.type === "prefs" ||
              notice.type === "outreach" ||
              notice.type === "custody" ||
              notice.type === "approval"
            ? notice.type === "presence"
              ? notice.actorId
              : notice.userId
            : notice.type === "node.connected"
              ? notice.nodeId
              : "";
    const dispatchRealtime = Effect.fn("HubServer.dispatchRealtime")(function* <E>(
      realtime: Queue.Dequeue<{ readonly payload: string }, E>,
    ) {
      const lanes = yield* Effect.forEach(Array.from({ length: HUB_REALTIME_LANES }), () =>
        Queue.unbounded<LaneNotice>(),
      );
      for (const lane of lanes) {
        yield* Effect.forkScoped(
          Effect.forever(
            Queue.take(lane).pipe(
              Effect.flatMap((notice) =>
                handleNotice(notice).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Hub 实时通知处理失败", { type: notice.type, cause }),
                  ),
                ),
              ),
            ),
          ),
        );
      }
      return yield* Effect.forever(
        Queue.take(realtime).pipe(
          Effect.flatMap((message) => {
            const notice = Option.getOrUndefined(decodeRealtimeNotice(message.payload));
            if (!notice) return Effect.void;
            if (notice.type === "fanout") {
              const received = streamFanout?.receive(notice);
              if (!received) return Effect.void;
              if (received.frame.type === "stream.delta") {
                return store
                  .deliverRoomFrame(received.roomId, received.frame)
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Hub 房间帧投递失败", { cause }),
                    ),
                  );
              }
              return Queue.offer(lanes[laneIndex(received.roomId)]!, {
                type: "room.frame",
                roomId: received.roomId,
                frame: received.frame,
              });
            }
            if (notice.type === "local.frame") {
              const pending = localRoomFrames?.take(notice.id);
              if (!pending) return Effect.void;
              return Queue.offer(lanes[laneIndex(pending.roomId)]!, {
                type: "room.frame",
                roomId: pending.roomId,
                frame: pending.frame,
              });
            }
            if (notice.type === "dispatch") return Effect.sync(() => nodes.notify(notice.nodeId));
            if (notice.type === "task.status")
              return Effect.sync(() => nodes.notifyTaskStatus(notice.roomId));
            return Queue.offer(lanes[laneIndex(laneKey(notice))]!, notice);
          }),
        ),
      );
    });

    const sessionNotificationsReady = await runtime.runPromise(Deferred.make<void>());
    const sessionNotifications = runtime.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          const pg = yield* PgClient.PgClient;
          const revocations = yield* pg.listen(HubStore.HUB_SESSION_REVOKED_CHANNEL);
          const realtime = yield* pg.listen(HUB_REALTIME_CHANNEL);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              setSessionNotificationsReady(true);
              sessionAuth.setSessionCacheReady(true);
            }),
            () =>
              Effect.sync(() => {
                sessionAuth.setSessionCacheReady(false);
                setSessionNotificationsReady(false);
                streamFanout?.clear?.();
              }),
          );
          yield* Deferred.succeed(sessionNotificationsReady, undefined);
          return yield* Effect.all(
            [
              Effect.forever(
                Queue.take(revocations).pipe(
                  Effect.tap((message) =>
                    Effect.sync(() => {
                      if (message.payload) {
                        sessionAuth.invalidateSessionHash(message.payload);
                        disconnectSession(message.payload);
                      }
                    }),
                  ),
                ),
              ),
              dispatchRealtime(realtime),
            ],
            { concurrency: "unbounded" },
          );
        }),
      ).pipe(Effect.retry({ schedule: Schedule.spaced("1 second") })),
    );
    try {
      await runtime.runPromise(
        Deferred.await(sessionNotificationsReady).pipe(Effect.timeout("10 seconds")),
      );
    } catch (error) {
      await runtime.runPromise(Fiber.interrupt(sessionNotifications));
      throw error;
    }
    const presenceSweep = runtime.runFork(
      store.sweepPresence().pipe(
        Effect.catchCause((cause) => Effect.logWarning("Hub 在线状态续期失败", { cause })),
        Effect.repeat(Schedule.spaced("1 minute")),
      ),
    );
    // 延后首次执行，避免多实例刚启动时同时扫描并与上线登录流量竞争数据库，也让测试可确定性触发清理。
    const pruneSweep = runtime.runFork(
      Effect.sleep("1 minute").pipe(
        Effect.andThen(
          store.pruneExpiredRecords().pipe(
            Effect.catchCause((cause) => Effect.logWarning("Hub 过期记录清理失败", { cause })),
            Effect.repeat(Schedule.spaced("1 hour")),
          ),
        ),
      ),
    );
    // 外派到期与告别超时扫描；派发前也会同步校验，只有终态推送给 Owner。
    const sweepOutreaches = store.sweepOutreaches().pipe(
      Effect.tap((pushes) =>
        Effect.sync(() => {
          for (const { userId, notice } of pushes) notify([userId], notice);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Hub 外派到期扫描失败", { cause }).pipe(Effect.as([])),
      ),
    );
    const sweepCustody = store.sweepCustody().pipe(
      Effect.tap((pushes) =>
        Effect.sync(() => {
          for (const { userId, notice } of pushes) notify([userId], notice);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Hub 托管值守宽限与到期扫描失败", { cause }).pipe(Effect.as([])),
      ),
    );
    const outreachSweep = runtime.runFork(
      sweepOutreaches.pipe(Effect.repeat(Schedule.spaced("30 seconds"))),
    );
    const custodySweep = runtime.runFork(
      sweepCustody.pipe(Effect.repeat(Schedule.spaced("5 seconds"))),
    );
    const httpHandler = createHttpHandler(
      transport,
      config.allowDevAuth === true,
      nodes,
      sessionAuth,
      config.inviteCode,
      config.avatarsDir,
      {
        ...(config.headlessRuntimeArchivePath
          ? { archivePath: config.headlessRuntimeArchivePath }
          : {}),
        ...(config.publicHubBaseUrl ? { publicHubBaseUrl: config.publicHubBaseUrl } : {}),
      },
    );
    const metrics = createHubMetrics();
    server.on("request", (req, res) => {
      const urlPath = (req.url ?? "").split("?", 1)[0]?.replace(/^\/club(?=\/)/, "");
      if (req.method === "GET" && (urlPath === "/metrics" || urlPath === "/api/hub/metrics")) {
        if (!isMetricsRequestAuthorized(req)) {
          req.resume();
          res.writeHead(404, { "cache-control": "no-store", "content-length": "0" });
          res.end();
          return;
        }
        const body = metrics.render({
          sessionCache: sessionAuth.getSessionCacheStats(),
          compression: getCompressionStats(),
          ws: getWsStats(),
        });
        res.writeHead(200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        });
        res.end(body);
        return;
      }
      if (shuttingDown) {
        req.resume();
        res.writeHead(503, {
          connection: "close",
          "cache-control": "no-store",
          "content-length": "0",
        });
        res.end();
        return;
      }
      const startMs = performance.now();
      res.once("finish", () => {
        metrics.recordHttpRequest(res.statusCode, performance.now() - startMs);
      });
      httpHandler(req, res);
    });
    server.listen(config.port ?? 0, config.host ?? "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const { port } = server.address() as { port: number };
    return {
      port,
      broker,
      /** 立即执行一次外派到期扫描（测试使用）。 */
      sweepOutreaches: () => runtime.runPromise(sweepOutreaches),
      /** 立即执行一次托管宽限与到期扫描（测试使用）。 */
      sweepCustody: () => runtime.runPromise(sweepCustody),
      /** 立即执行一次过期会话与登记记录分批清理（测试使用）。 */
      pruneExpiredRecords: (options?: { readonly batchSize?: number }) =>
        runtime.runPromise(store.pruneExpiredRecords(options)),
      async close(options?: { readonly drainMs?: number }) {
        shuttingDown = true;
        endIdleSockets();
        if (options?.drainMs !== undefined) await drain(options.drainMs);
        stopHeartbeat();
        closePeerRelays();
        for (const wss of sockets) for (const socket of wss.clients) socket.terminate();
        endIdleSockets();
        // Node server.close() 内部会调用 closeIdleConnections()，可能截断仍有待写缓冲的慢响应；
        // 先等待在途响应完成或超时，再关闭监听句柄。
        if (activeSocketRequests.size > 0) {
          await runtime.runPromise(
            Effect.callback<void>((resume) => {
              if (activeSocketRequests.size === 0) {
                resume(Effect.void);
                return;
              }
              onAllRequestsIdle = () => resume(Effect.void);
              return Effect.sync(() => {
                onAllRequestsIdle = null;
              });
            }).pipe(Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.void })),
          );
          onAllRequestsIdle = null;
        }
        try {
          await runtime.runPromise(Fiber.interrupt(sessionNotifications));
          await Promise.all([
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
            ...sockets.map(
              (wss) =>
                new Promise<void>((resolve, reject) =>
                  wss.close((error) => (error ? reject(error) : resolve())),
                ),
            ),
          ]);
          await nodes.awaitIdle();
          await Promise.all(pendingPushes);
          await runtime.runPromise(Fiber.interrupt(presenceSweep));
          await runtime.runPromise(Fiber.interrupt(outreachSweep));
          await runtime.runPromise(Fiber.interrupt(custodySweep));
          await runtime.runPromise(Fiber.interrupt(pruneSweep));
          await runtime.runPromise(store.releasePresence()).catch((error: unknown) => {
            Effect.runSync(Effect.logWarning("Hub 关闭时清理在线状态失败", { error }));
          });
        } finally {
          localRoomFrames?.clear();
          await runtime.dispose();
        }
      },
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
