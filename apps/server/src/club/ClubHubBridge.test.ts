// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- 通过真实的本机 HTTP 和 WebSocket 验证中继。
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as ConfigProvider from "effect/ConfigProvider";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import { it, expect } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  ClubMemoryResult,
  CommandId,
  type DesktopHostWakeEvent,
  EnvironmentId,
  EventId,
  type HubNodeFrame,
  HubOutreachResult,
  HubPushDeviceRegisterResult,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  RunId,
  RuntimeRequestId,
  HubAddMemberResult,
  HubRoomResult,
  HubSendMessageResult,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { makeLocalFileTracer, type EffectTraceRecord } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import type { PushNotice } from "../../../hub/src/apns.ts";
import {
  expectJson,
  hubClient,
  openSocket,
  openNode,
  startTestHub,
} from "../../../hub/src/server.testFixture.ts";
import {
  ClaudeOrchestratorReplayHarness,
  claudeBackgroundWakeResultLabel,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import { CLAUDE_MODEL_SELECTION } from "../orchestration-v2/testkit/fixtures/shared.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { AcpRegistryOrchestratorReplayHarness } from "../orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readReplayFixtureTranscript } from "../orchestration-v2/testkit/ProviderReplayFixtures.ts";
import { layerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClubHubBridge from "./ClubHubBridge.ts";
import * as ClubMemories from "./ClubMemories.ts";
import * as ClubOutreach from "./outreach/ClubOutreach.ts";

const DEFAULT_NOW = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const acquireTestHub = (options?: Parameters<typeof startTestHub>[1]) =>
  Effect.acquireRelease(
    Effect.promise(() => startTestHub(true, options)),
    (fixture) => Effect.promise(() => fixture.close()),
  );

const acquireMockNodeHub = (
  opts: {
    readonly onHttp?: NodeHttp.RequestListener;
    readonly onConnection?: (socket: import("node:net").Socket) => void;
    readonly onUpgrade?: (
      request: NodeHttp.IncomingMessage,
      socket: import("node:stream").Duplex,
      head: Buffer,
      wss: NodeWS.WebSocketServer,
    ) => void;
    readonly onSocket?: (ws: NodeWS.WebSocket) => void;
    readonly onFrame?: (frame: HubNodeFrame, ws: NodeWS.WebSocket) => void;
    readonly autoPong?: boolean;
    readonly handleProtocols?: (
      protocols: Set<string>,
      request: NodeHttp.IncomingMessage,
    ) => string | false;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const sockets = new Set<import("node:net").Socket>();
      const server = opts.onHttp ? NodeHttp.createServer(opts.onHttp) : NodeHttp.createServer();
      const wss = new NodeWS.WebSocketServer({
        noServer: true,
        ...(opts.autoPong !== undefined ? { autoPong: opts.autoPong } : {}),
        ...(opts.handleProtocols ? { handleProtocols: opts.handleProtocols } : {}),
      });
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        opts.onConnection?.(socket);
      });
      if (opts.onUpgrade) {
        server.on("upgrade", (request, socket, head) =>
          opts.onUpgrade!(request, socket, head, wss),
        );
      } else if (opts.onSocket || opts.onFrame) {
        server.on("upgrade", (request, socket, head) => {
          wss.handleUpgrade(request, socket, head, (ws) => {
            opts.onSocket?.(ws);
            if (opts.onFrame) {
              ws.on("message", (raw) => opts.onFrame!(JSON.parse(String(raw)) as HubNodeFrame, ws));
            }
          });
        });
      }
      server.listen(0, "127.0.0.1");
      await NodeEvents.EventEmitter.once(server, "listening");
      return { server, wss, sockets, port: (server.address() as { port: number }).port };
    }),
    ({ server, wss, sockets }) =>
      Effect.promise(async () => {
        for (const ws of wss.clients) ws.terminate();
        for (const socket of sockets) socket.destroy();
        await Promise.all([
          new Promise<void>((resolve) => server.close(() => resolve())),
          new Promise<void>((resolve) => wss.close(() => resolve())),
        ]);
      }),
  );

const makeEnvLayer = (environmentId: EnvironmentId | string, label = "测试 Mac") =>
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make(environmentId),
      label,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "test",
      capabilities: { repositoryIdentity: false },
    }),
  });

const emptyShellSnapshot = {
  schemaVersion: 1 as const,
  snapshotSequence: 0,
  threads: [],
  archivedThreads: [],
};

const makeMockThreadsLayer = (
  overrides: Partial<ThreadManagement.ThreadManagementService["Service"]> = {},
) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    streamDomainEvents: Stream.empty,
    getShellSnapshot: () => Effect.succeed(emptyShellSnapshot as never),
    ...overrides,
  });

const registerIosPushDevice = (origin: string, token: string, deviceId: string, pushChar = "a") =>
  Effect.promise(() =>
    hubClient(origin, token)
      .request("/api/hub/push/devices", {
        deviceId,
        platform: "ios",
        pushToken: pushChar.repeat(64),
        apsEnvironment: "development",
        bundleId: "dev.club.ios",
      })
      .then((response) => expectJson(response, HubPushDeviceRegisterResult)),
  );

const createHubRoom = (http: ReturnType<typeof hubClient>, body: Record<string, unknown>) =>
  Effect.promise(() =>
    http
      .request("/api/hub/rooms", body)
      .then((response) => expectJson(response, HubRoomResult))
      .then(({ room }) => room),
  );

const addHubRoomMember = (
  http: ReturnType<typeof hubClient>,
  roomId: string,
  actorKind: "user" | "agent",
  actorId: string,
) =>
  Effect.promise(() =>
    http
      .request(`/api/hub/rooms/${roomId}/members`, { actorKind, actorId })
      .then((response) => expectJson(response, HubAddMemberResult)),
  );

const seedHubNodeAndAgent = (
  query: (sql: string) => Promise<string>,
  environmentId: EnvironmentId,
  userId: string,
  nodeName: string,
  agentId: string,
  agentName: string,
) =>
  Effect.promise(() =>
    query(`
      INSERT INTO hub_nodes (id, owner_user_id, name) VALUES ('${environmentId}', '${userId}', '${nodeName}');
      INSERT INTO hub_agents (id, owner_user_id, node_id, name) VALUES ('${agentId}', '${userId}', '${environmentId}', '${agentName}');
    `),
  );

const makeMockFolders = (projectId: ProjectId, scratch = false) =>
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    ensureScratchProject: scratch ? Effect.succeed({ projectId }) : Effect.die("已绑定项目"),
    isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
  });

const makePairingAuthLayer = (
  id: string,
  credential: string,
  subject: string,
  checkScopes = false,
) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    listPairingLinks: () => Effect.succeed([]),
    createPairingLink: (input) => {
      if (checkScopes) expect(input?.scopes).toEqual(AuthStandardClientScopes);
      return Effect.succeed({
        id,
        credential,
        scopes: AuthStandardClientScopes,
        subject,
        createdAt: DateTime.makeUnsafe("2026-11-23T11:45:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2026-11-23T12:00:00.000Z"),
      });
    },
    revokePairingLink: () => Effect.succeed(true),
  });

const CODEX_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const makeAgentSettingsLayer = (
  agentId: string,
  name: string,
  opts: {
    readonly description?: string;
    readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
    readonly defaultProjectId?: ProjectId | null;
    readonly providerInstances?: Record<
      string,
      { readonly driver: string; readonly enabled: boolean }
    >;
    readonly responseStreamingMode?: "paragraph" | "turn";
  } = {},
) =>
  ServerSettings.layerTest({
    ...(opts.responseStreamingMode ? { responseStreamingMode: opts.responseStreamingMode } : {}),
    ...(opts.providerInstances ? { providerInstances: opts.providerInstances as never } : {}),
    clubAgents: {
      [agentId]: {
        name,
        description: opts.description ?? "",
        modelSelection: opts.modelSelection ?? CODEX_MODEL_SELECTION,
        defaultProjectId:
          opts.defaultProjectId === undefined
            ? ProjectId.make("project:club")
            : opts.defaultProjectId,
      },
    },
  }).pipe(Layer.orDie);

const mockBridgeOptions = (port: number) => ({
  url: `http://127.0.0.1:${port}`,
  token: "mock-hub-token",
  heartbeatIntervalMs: 0,
  wakeCheckIntervalMs: 0,
  reconnectDelay: Duration.millis(10),
});

const makeBridgeDeps = (
  threadsLayer: Layer.Layer<ThreadManagement.ThreadManagementService>,
  environmentId: EnvironmentId | string,
  label: string,
  settingsLayer: Layer.Layer<ServerSettings.ServerSettingsService> = ServerSettings.layerTest(
    {},
  ).pipe(Layer.orDie),
) =>
  Layer.mergeAll(
    threadsLayer,
    settingsLayer,
    makeEnvLayer(environmentId, label),
    SqlitePersistence.layerMemory,
  );

const makeInMemoryThreadDispatch =
  (shells: Map<ThreadId, ReturnType<typeof liveThreadShell>>) =>
  (command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0]) => {
    if (command.type === "thread.create") {
      shells.set(command.threadId, {
        ...liveThreadShell(command.threadId),
        projectId: command.projectId,
        club: command.club,
        title: command.title,
      });
    }
    return Effect.succeed({ storedEvents: [] } as never);
  };

const makeHubMessage = (
  seq: number,
  senderKind: "user" | "agent",
  senderId: string,
  text: string,
  overrides: Partial<{
    readonly id: string;
    readonly roomId: string;
    readonly clientMsgId: string | null;
    readonly createdAt: string;
  }> = {},
) => ({
  id: overrides.id ?? `m${seq}`,
  roomId: overrides.roomId ?? "room",
  seq,
  clientMsgId: overrides.clientMsgId ?? null,
  senderKind,
  senderId,
  msgType: "text" as const,
  body: { text },
  replyToSeq: null,
  mentions: [],
  createdAt: overrides.createdAt ?? "2026-12-07T00:00:00.000Z",
});

const makeInputDispatchFrame = (
  overrides: Partial<Parameters<typeof ClubHubBridge.dispatchText>[0]> & {
    readonly dispatchId: string;
    readonly agentId: string;
    readonly message: ReturnType<typeof makeHubMessage>;
  },
) => ({
  type: "input.dispatch" as const,
  roomName: "群" as string | null,
  roomKind: "task" as const,
  contextMessages: [],
  ...overrides,
});

const makeRunPayload = (
  threadId: ThreadId,
  id: RunId | string,
  status: "completed" | "failed" | "interrupted" | "running",
  opts: {
    readonly ordinal?: number;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
    readonly userMessageId?: string;
    readonly rootNodeId?: NodeId | null;
    readonly at?: DateTime.Utc;
  } = {},
) => {
  const at = opts.at ?? DEFAULT_NOW;
  const runId = RunId.make(id);
  const providerInstanceId = opts.providerInstanceId ?? CLAUDE_MODEL_SELECTION.instanceId;
  return {
    id: runId,
    threadId,
    ordinal: opts.ordinal ?? 1,
    providerInstanceId,
    modelSelection: opts.modelSelection ?? {
      instanceId: providerInstanceId,
      model:
        providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId
          ? CLAUDE_MODEL_SELECTION.model
          : "gpt-5.4",
    },
    providerThreadId: null,
    userMessageId: MessageId.make(opts.userMessageId ?? `msg:${runId}`),
    rootNodeId: opts.rootNodeId === undefined ? null : opts.rootNodeId,
    activeAttemptId: null,
    status,
    requestedAt: at,
    startedAt: at,
    completedAt: status === "running" ? null : at,
    checkpointId: null,
    contextHandoffId: null,
  };
};

const makeRunUpdatedEvent = (
  threadId: ThreadId,
  id: string,
  status: "completed" | "failed" | "interrupted" = "completed",
  opts: {
    readonly eventId?: string;
    readonly occurredAt?: DateTime.Utc;
    readonly payloadAt?: DateTime.Utc;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly rootNodeId?: NodeId | null;
  } = {},
): Extract<OrchestrationV2DomainEvent, { type: "run.updated" }> => {
  const at = opts.occurredAt ?? DEFAULT_NOW;
  const payload = makeRunPayload(threadId, id, status, {
    ...(opts.providerInstanceId ? { providerInstanceId: opts.providerInstanceId } : {}),
    ...(opts.rootNodeId !== undefined ? { rootNodeId: opts.rootNodeId } : {}),
    at: opts.payloadAt ?? at,
  });
  return {
    type: "run.updated",
    id: EventId.make(opts.eventId ?? `event:${threadId}:${id}:${status}`),
    threadId,
    ...(opts.providerInstanceId
      ? { runId: payload.id, providerInstanceId: opts.providerInstanceId }
      : {}),
    occurredAt: at,
    payload,
  };
};

const makeRuntimeRequestEvent = (
  threadId: ThreadId,
  id: string,
  kind: "command" | "user_input" = "command",
  opts: {
    readonly eventId?: string;
    readonly runId?: string;
    readonly nodeId?: string;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly at?: DateTime.Utc;
    readonly status?: "pending" | "resolved" | "cancelled";
  } = {},
): Extract<OrchestrationV2DomainEvent, { type: "runtime-request.updated" }> => {
  const at = opts.at ?? DEFAULT_NOW;
  const nodeId = NodeId.make(opts.nodeId ?? "runtime-node");
  const status = opts.status ?? "pending";
  return {
    type: "runtime-request.updated",
    id: EventId.make(opts.eventId ?? `event:${id}`),
    threadId,
    ...(opts.runId ? { runId: RunId.make(opts.runId), nodeId } : {}),
    ...(opts.providerInstanceId ? { providerInstanceId: opts.providerInstanceId } : {}),
    occurredAt: at,
    payload: {
      id: RuntimeRequestId.make(id),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      status,
      createdAt: at,
      resolvedAt: status === "pending" ? null : at,
      responseCapability: { type: "message" },
    },
  };
};

const makeTurnItem = <T extends Record<string, unknown>>(
  threadId: ThreadId,
  fields: T,
  at = DEFAULT_NOW,
): OrchestrationV2TurnItem =>
  ({
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    nodeId: null,
    runId: null,
    threadId,
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

const makeReplayBridgeRuntime = <RFol, EFol, RMem = never, EMem = never>(opts: {
  readonly name: string;
  readonly registryLayer: Layer.Layer<
    Layer.Success<Parameters<typeof layerWithRegistry>[1]>,
    never,
    Layer.Services<Parameters<typeof layerWithRegistry>[1]>
  >;
  readonly settingsLayer: Layer.Layer<ServerSettings.ServerSettingsService>;
  readonly folders: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders, EFol, RFol>;
  readonly runContinuationWorker?: boolean;
  readonly memoryLayer?: Layer.Layer<ClubMemories.ClubMemories, EMem, RMem>;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(opts.name);
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = layerWithRegistry(
      { name: opts.name, runtimePolicyOverride: { cwd } },
      opts.registryLayer,
      {
        settingsLayer: opts.settingsLayer,
        databaseLayer,
        runContinuationWorker: opts.runContinuationWorker ?? false,
      },
    ).pipe(Layer.provide(opts.folders));
    const runtime = opts.memoryLayer
      ? baseRuntime.pipe(Layer.provideMerge(opts.memoryLayer))
      : baseRuntime;
    const threadsLayer = ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          runtime,
          opts.settingsLayer,
          CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer)),
        ),
      ),
    );
    return { databaseLayer, threadsLayer };
  });

const withPushBridgeHarness = (opts: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly ownerName: string;
  readonly deviceId: string;
  readonly pushChar: string;
  readonly getThreadRecords: NonNullable<
    ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"]
  >;
  readonly getThreadShell: NonNullable<
    ThreadManagement.ThreadManagementService["Service"]["getThreadShell"]
  >;
  readonly shouldResolve: (notices: ReadonlyArray<PushNotice>, notice: PushNotice) => boolean;
  readonly beforeStart?: (ctx: {
    readonly origin: string;
    readonly token: string;
    readonly events: PubSub.PubSub<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<void>;
  readonly onReady: (events: PubSub.PubSub<OrchestrationV2DomainEvent>) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const notices: PushNotice[] = [];
    const delivered = Promise.withResolvers<void>();
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const subscribed = yield* Deferred.make<void>();
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.unwrap(
        PubSub.subscribe(events).pipe(
          Effect.tap(() => Deferred.succeed(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
      getThreadRecords: opts.getThreadRecords,
      getThreadShell: opts.getThreadShell,
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { origin, session } = yield* acquireTestHub({
          apnsSender: async (_target, notice) => {
            notices.push(notice);
            if (opts.shouldResolve(notices, notice)) delivered.resolve();
          },
        });
        const user = yield* Effect.promise(() => session(opts.ownerName));
        yield* registerIosPushDevice(origin, user.token, opts.deviceId, opts.pushChar);
        if (opts.beforeStart) {
          yield* opts.beforeStart({ origin, token: user.token, events });
        }
        const bridge = yield* ClubHubBridge.start({ url: origin, token: user.token });
        yield* Deferred.await(subscribed);
        yield* opts.onReady(events);
        yield* Effect.promise(() => delivered.promise);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            threadsLayer,
            makeEnvLayer(opts.environmentId, opts.label),
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest({}).pipe(Layer.orDie),
          ),
        ),
      ),
    );
    return notices;
  });

const runCases = [
  "group",
  "task",
  "stopped",
  "background",
  "background-offline",
  "background-failed",
] as const;

it.live.each(runCases)(
  "%s 派发交给真实 T3 执行，正常结束时回传结果和完成表情，Node 重连后同一 Run 只提交一次结果，执行失败或被停止时清理流式输出和进行中表情",
  (kind) =>
    Effect.gen(function* () {
      const { origin, port, query, session } = yield* acquireTestHub();
      const user = yield* Effect.promise(() => session("hub-owner"));
      const http = hubClient(origin, user.token);
      const q = (sql: string) => Effect.promise(() => query(sql));
      const parent = yield* createHubRoom(http, {
        kind: "group",
        name: "验收群",
        visibility: "private",
      });
      const client = yield* Effect.promise(() => openSocket(port, user.token));
      yield* Effect.promise(() => client.sync());

      if (kind === "group") {
        for (const [path, content] of [
          ["/api/hub/owner-memory", "测试账号个人偏好"],
          [`/api/hub/rooms/${parent.id}/memory`, "测试群协作约定"],
        ] as const) {
          yield* Effect.promise(() =>
            fetch(origin + path, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${user.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ content, expectedVersion: 0 }),
            }).then((response) => expectJson(response, ClubMemoryResult)),
          );
        }
      }
      const background = kind.startsWith("background");
      let allowReconnect = true;
      const modelSelection = background
        ? CLAUDE_MODEL_SELECTION
        : { instanceId: ProviderInstanceId.make("acpRegistry"), model: "grok-build" };
      const projectId = ProjectId.make("hub-project");
      const scratch = kind === "group";
      const folders = makeMockFolders(projectId, scratch);
      const settingsLayer = ServerSettings.layerTest({
        responseStreamingMode: "paragraph",
        defaultModelSelection: {
          ...modelSelection,
          options: [{ id: "reasoningEffort", value: "low" }],
        },
        providerInstances: {
          [modelSelection.instanceId]: {
            driver: background ? "claudeAgent" : "acpRegistry",
            enabled: true,
          },
        },
        clubAgents: {
          agent: {
            name: "验收 Agent",
            description: "负责验收",
            modelSelection,
            defaultProjectId: scratch ? null : projectId,
          },
        },
      }).pipe(Layer.orDie);
      const gate = makeProviderReplayGate(
        background
          ? ["background_tasks_changed:empty", claudeBackgroundWakeResultLabel(1)]
          : ["assistant.2"],
      );
      const environmentId = EnvironmentId.make("bridge-test-node");
      const presence = (status: "online" | "offline") =>
        Effect.promise(() =>
          client.next(
            "presence.update",
            (frame) => frame.actorId === "agent" && frame.status === status,
          ),
        );
      let tokenRequests = 0;
      const options =
        kind === "group"
          ? {
              url: origin,
              getToken: () => Effect.sync(() => (++tokenRequests === 1 ? undefined : user.token)),
              endpoints: ["https://node.example/"],
              pairingUrl: "https://node.example/pair",
            }
          : {
              url: origin,
              getToken: () => Effect.sync(() => (allowReconnect ? user.token : undefined)),
            };

      // 无 phase 的过程说明夹在工具调用之间，群里只应提交最后一条回复。
      const update = (label: string, update: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label,
        frame: {
          kind: "notification",
          method: "session/update",
          params: { sessionId: "grok-replay-session-1", update },
        },
      });
      const interimToolCalls = ["first", "second"].flatMap((id, index) => [
        update(`tool.${id}.started`, {
          sessionUpdate: "tool_call",
          toolCallId: id,
          title: `Read ${id}`,
          kind: "read",
          status: "pending",
          rawInput: { path: `/tmp/${id}.json` },
        }),
        update(`tool.${id}.completed`, {
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: "completed",
          rawOutput: { content: "{}" },
        }),
        ...(index === 0
          ? [
              update("assistant.interim", {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "interim check " },
              }),
            ]
          : []),
      ]);
      const publicToolResult = { sentMessage: "正在记录公开进展" };
      const publicToolCalls = [
        update("public-send.started", {
          sessionUpdate: "tool_call",
          toolCallId: "public-send",
          title: "send_to_user",
          kind: "execute",
          status: "pending",
          _meta: { serverId: "t3-code", toolName: "send_to_user" },
          rawInput: { text: publicToolResult.sentMessage },
        }),
        update("public-send.completed", {
          sessionUpdate: "tool_call_update",
          toolCallId: "public-send",
          status: "completed",
          rawOutput: publicToolResult,
        }),
      ];
      const recording = yield* readReplayFixtureTranscript(
        new URL(
          background
            ? "../orchestration-v2/testkit/fixtures/claude_background_task_after_root/claude_transcript.ndjson"
            : "../orchestration-v2/testkit/fixtures/simple/registry_transcript.ndjson",
          import.meta.url,
        ),
      );
      const registryLayer = background
        ? ClaudeOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(
            yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
              ...recording,
              entries: recording.entries.map((entry) =>
                kind === "background-failed" &&
                entry.type === "emit_inbound" &&
                entry.label === claudeBackgroundWakeResultLabel(1) &&
                typeof entry.frame === "object" &&
                entry.frame !== null
                  ? {
                      ...entry,
                      frame: {
                        ...entry.frame,
                        subtype: "error_during_execution",
                        is_error: true,
                        errors: ["fixture wake failed"],
                      },
                    }
                  : entry.type === "expect_outbound" && entry.label === "prompt.offer:1"
                    ? {
                        ...entry,
                        frame: {
                          type: "prompt.offer",
                          message: {
                            type: "user",
                            message: {
                              role: "user",
                              content: [
                                "当前 Agent：验收 Agent",
                                "Agent 说明：负责验收",
                                "Club 房间：验收任务",
                                `当前消息（${user.user.name}）：`,
                                "请执行验收",
                              ].join("\n"),
                            },
                            parent_tool_use_id: null,
                          },
                        },
                      }
                    : entry,
              ),
            }),
            { replayGate: gate },
          ).pipe(Layer.orDie)
        : AcpRegistryOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(
            yield* AcpRegistryOrchestratorReplayHarness.decodeTranscript({
              ...recording,
              entries: recording.entries.flatMap((entry): Array<typeof entry> =>
                entry.type === "expect_outbound" && entry.label === "session.prompt"
                  ? [
                      {
                        ...entry,
                        frame: {
                          kind: "request",
                          method: "session/prompt",
                          params: {
                            sessionId: "grok-replay-session-1",
                            prompt:
                              kind === "group"
                                ? [
                                    {
                                      type: "text",
                                      text: "<any>负责验收<any>测试 Agent 经验<any>测试账号个人偏好<any>测试群协作约定<any>请执行验收<any>",
                                    },
                                    "<any>",
                                  ]
                                : "<any>",
                          },
                        },
                      },
                    ]
                  : kind === "group" &&
                      entry.type === "emit_inbound" &&
                      entry.label === "assistant.1"
                    ? [entry, ...interimToolCalls, ...publicToolCalls]
                    : [entry],
              ),
            }),
            { replayGate: gate },
          ).pipe(Layer.orDie);
      const memoryLayer =
        kind === "group"
          ? ClubMemories.layer.pipe(
              Layer.provide(Layer.merge(settingsLayer, SqlitePersistence.layerMemory)),
              Layer.provide(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLUB_HUB_URL: origin } })),
              ),
            )
          : Layer.empty;
      const { databaseLayer, threadsLayer } = yield* makeReplayBridgeRuntime({
        name: "club-hub-bridge",
        registryLayer,
        settingsLayer,
        folders,
        runContinuationWorker: background,
        ...(kind === "group" ? { memoryLayer: memoryLayer as never } : {}),
      });

      const registerReplacementNode = () =>
        Effect.gen(function* () {
          const replacement = yield* Effect.acquireRelease(
            Effect.promise(() => openNode(port, user.token)),
            (socket) => Effect.promise(() => socket.close()),
          );
          replacement.send({
            type: "node.register",
            nodeId: environmentId,
            name: "替换连接",
            agents: [
              {
                id: "agent",
                name: "验收 Agent",
                description: "",
                avatarUrl: null,
                mentionable: true,
              },
            ],
          });
          return replacement;
        });

      const queryReactions = (roomId: string) =>
        q(
          `SELECT emoji FROM hub_message_reactions WHERE room_id = '${roomId}' AND message_seq = 1`,
        );
      const waitReaction = (roomId: string, emoji: string, active: boolean) =>
        Effect.promise(() =>
          client.next(
            "reaction.updated",
            ({ reaction }) =>
              reaction.roomId === roomId && reaction.emoji === emoji && reaction.active === active,
          ),
        );
      const waitDeltaDone = (runId: string) =>
        Effect.promise(() =>
          client.next("stream.delta", (frame) => frame.runId === runId && frame.done === true),
        );

      yield* Effect.gen(function* () {
        if (kind === "group") {
          const memories = yield* ClubMemories.ClubMemories;
          yield* memories.putAgent("agent", { content: "测试 Agent 经验", expectedVersion: 0 });
        }
        yield* seedHubNodeAndAgent(
          query,
          environmentId,
          user.user.id,
          "验收节点",
          "agent",
          "验收 Agent",
        );
        yield* addHubRoomMember(http, parent.id, "agent", "agent");
        const initial = yield* ClubHubBridge.start(options);
        yield* presence("online");
        if (kind === "group") {
          expect(tokenRequests).toBe(2);
          expect(
            yield* q("SELECT (endpoints_json::jsonb ->> 0) || ' ' || pairing_url FROM hub_nodes"),
          ).toBe("https://node.example/ https://node.example/pair");
        }
        yield* Fiber.interrupt(initial);
        yield* presence("offline");

        let room = parent;
        if (kind !== "group") {
          room = yield* createHubRoom(http, {
            kind: "task",
            name: "验收任务",
            parentRoomId: parent.id,
            assigneeAgentId: "agent",
            body: "请执行验收",
            requestId: "bridge-task",
          });
        } else {
          const input = {
            type: "msg.send",
            roomId: room.id,
            clientMsgId: "bridge-test",
            msgType: "text",
            body: { text: "请执行验收" },
            mentions: [{ actorKind: "agent", actorId: "agent" }],
          } as const;
          client.send(input);
          client.send(input);
          yield* Effect.promise(() => client.next("msg.ack"));
          yield* Effect.promise(() => client.next("msg.ack"));
          // @自有 Agent 派发到群会话，由 Agent 判断直接回复还是建任务。
          expect(yield* q("SELECT count(*) FROM hub_rooms WHERE kind = 'task'")).toBe("0");
        }
        expect(yield* q("SELECT status FROM hub_node_dispatches")).toBe("queued");

        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = ThreadId.make(`club-hub:${room.id}:agent`);
        const privateSelection =
          kind === "group" || kind === "task"
            ? {
                ...modelSelection,
                options: [
                  { id: "reasoningEffort", value: "high" },
                  { id: "serviceTier", value: "priority" },
                ],
              }
            : modelSelection;
        const createLocalThread = (
          commandId: string,
          id: ThreadId,
          club:
            | { readonly kind: "dm"; readonly agentId: string }
            | { readonly kind: "room"; readonly agentId: string; readonly hubRoomId: string },
          title: string,
          selection: typeof modelSelection,
        ) =>
          threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(commandId),
            createdBy: "user",
            creationSource: "server",
            threadId: id,
            projectId,
            club,
            title,
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        if (privateSelection !== modelSelection) {
          yield* createLocalThread(
            "create-agent-dm",
            ThreadId.make(kind === "task" ? "legacy-agent-dm" : "agent"),
            { kind: "dm", agentId: "agent" },
            "验收 Agent",
            privateSelection,
          );
        }
        if (kind === "group") {
          yield* createLocalThread(
            "existing-group",
            threadId,
            { kind: "room", agentId: "agent", hubRoomId: room.id },
            "验收群",
            modelSelection,
          );
        }
        yield* ClubHubBridge.start(options);
        yield* presence("online");
        const failOnRunError = (msg: string) =>
          threads.streamStoredEventsFrom({ threadId }).pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "failed",
            ),
            Stream.runHead,
            Effect.andThen(Effect.die(msg)),
          );

        if (background) {
          const waiting = yield* Effect.raceFirst(
            Effect.promise(() =>
              client.next("stream.delta", ({ status }) => status === "等待后台任务…"),
            ),
            failOnRunError("后台续跑回放未启动"),
          );
          expect(waiting.runId).toMatch(/^bg_/);
          expect(yield* queryReactions(room.id)).toBe("👀");

          expect(gate.release("background_tasks_changed:empty")).toBe(true);
          const wakeDelta = yield* Effect.promise(() =>
            client.next(
              "stream.delta",
              ({ runId, status }) => runId !== waiting.runId && status === "运行中…",
            ),
          );
          yield* threads.streamStoredEventsFrom({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "message.updated" &&
                event.payload.role === "assistant" &&
                event.payload.text.includes("L2_WAKE"),
            ),
            Stream.runHead,
          );
          if (kind === "background-offline") {
            allowReconnect = false;
            const replacement = yield* registerReplacementNode();
            replacement.send({
              type: "stream.delta",
              roomId: "registration-barrier",
              agentId: "agent",
              runId: "registration-barrier",
              delta: "",
            });
            const registered = yield* Effect.promise(async () => {
              const frame = await replacement.next();
              return frame.type === "input.dispatch" ? replacement.next() : frame;
            });
            expect(registered).toMatchObject({ type: "error", roomId: "registration-barrier" });
            yield* Effect.promise(() => replacement.close());
          }
          expect(gate.release(claudeBackgroundWakeResultLabel(1))).toBe(true);
          if (kind === "background-offline") {
            yield* threads.streamStoredEventsFrom({ threadId }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === 2 &&
                  ThreadManagement.isTerminalRunStatus(event.payload.status),
              ),
              Stream.runHead,
            );
            allowReconnect = true;
          }
          if (kind === "background-failed") {
            yield* waitDeltaDone(wakeDelta.runId);
          } else {
            const { message } = yield* Effect.promise(() =>
              client.next(
                "msg.new",
                ({ message }) => message.clientMsgId?.startsWith("cont_") === true,
              ),
            );
            expect(message).toMatchObject({
              roomId: room.id,
              body: { text: "L2_WAKE: L2_BG_DONE" },
            });
          }
          yield* waitDeltaDone(waiting.runId);
          yield* waitReaction(
            room.id,
            kind === "background-failed" ? "👀" : "👌",
            kind !== "background-failed",
          );
          expect(yield* queryReactions(room.id)).toBe(kind === "background-failed" ? "" : "👌");
          expect(
            yield* q(
              `SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}' AND client_msg_id LIKE 'cont_%'`,
            ),
          ).toBe(kind === "background-failed" ? "0" : "1");
          return;
        }

        const firstDelta = yield* Effect.raceFirst(
          Effect.promise(() =>
            client.next("stream.delta", ({ delta }) => kind !== "group" || delta.length > 0),
          ),
          failOnRunError("Replay 在首段输出前失败"),
        );
        expect(firstDelta).toMatchObject(
          kind === "group"
            ? {
                agentId: "agent",
                delta: expect.stringMatching(/^(fixture simple |interim check )/u),
                snapshot: true,
              }
            : { agentId: "agent", delta: "", status: "运行中…" },
        );
        if (kind === "group") {
          const { message } = yield* Effect.promise(() =>
            client.next(
              "msg.new",
              ({ message }) => message.clientMsgId?.startsWith("send_") === true,
            ),
          );
          expect(message).toMatchObject({
            senderId: "agent",
            replyToSeq: 1,
            body: { text: publicToolResult.sentMessage },
          });
        }
        expect(yield* q(`SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}'`)).toBe(
          kind === "group" ? "2" : "1",
        );
        expect(yield* q("SELECT status FROM hub_node_dispatches")).toBe("sent");
        // Owner 本人发出的群消息由 Hub 核验，该轮 Club 工具视同本人输入。
        const activeRunId = (yield* threads.getThreadShell(threadId))?.activeRunId ?? null;
        expect(activeRunId).not.toBeNull();
        expect(yield* threads.isClubOwnerInput(threadId, activeRunId!)).toBe(true);

        if (kind === "stopped") {
          expect(yield* Effect.promise(() => gate.waitForReached("assistant.2"))).toBe(true);
          yield* threads.forceStopThread({ threadId });
          yield* waitDeltaDone(firstDelta.runId);
          yield* waitReaction(room.id, "👀", false);
          expect(yield* q("SELECT status FROM hub_node_dispatches")).toBe("failed");
          expect(yield* queryReactions(room.id)).toBe("");
          expect(yield* q(`SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}'`)).toBe(
            "1",
          );
          return;
        }

        const replacement = yield* registerReplacementNode();
        yield* presence("online");
        expect(yield* Effect.promise(() => replacement.next())).toMatchObject({
          type: "input.dispatch",
        });
        yield* Effect.promise(() => replacement.close());
        yield* presence("online");
        expect(gate.release("assistant.2")).toBe(true);

        const { message } = yield* Effect.promise(() =>
          client.next(
            "msg.new",
            ({ message }) =>
              message.senderKind === "agent" && !message.clientMsgId?.startsWith("send_"),
          ),
        );
        expect(message).toMatchObject({
          senderId: "agent",
          seq: kind === "group" ? 3 : 2,
          replyToSeq: 1,
          body: { text: kind === "group" ? "ok" : "fixture simple ok" },
        });
        expect(yield* q("SELECT status FROM hub_node_dispatches")).toBe("done");
        expect(
          yield* q(
            `SELECT last_read_seq FROM hub_room_members WHERE actor_kind = 'agent' AND room_id = '${room.id}'`,
          ),
        ).toBe(kind === "group" ? "3" : "2");

        const projection = yield* threads.getThreadProjection(threadId);
        expect(projection.thread.projectId).toBe(projectId);
        expect(projection.thread.modelSelection).toEqual(privateSelection);
        expect(projection.runs[0]?.modelSelection).toEqual(privateSelection);
        expect(projection.thread.club).toEqual({
          kind: kind === "group" ? "room" : "task",
          agentId: "agent",
          hubRoomId: room.id,
        });
        if (kind !== "group") expect(projection.thread.taskNumber).toBe(1);
        yield* waitReaction(room.id, "👀", true);
        yield* waitReaction(room.id, "👀", false);
        yield* waitReaction(room.id, "👌", true);
        expect(projection.runs).toHaveLength(1);
        expect(projection.runs[0]?.status).toBe("completed");
        const userMessages = projection.messages.filter((entry) => entry.role === "user");
        expect(userMessages).toHaveLength(1);
        expect(userMessages[0]?.text).toContain("验收 Agent");
        expect(userMessages[0]?.text).toContain("请执行验收");
        expect(userMessages[0]?.context?.clubHubInput).toMatchObject({
          roomId: room.id,
          roomKind: kind === "group" ? "group" : "task",
          senderKind: "user",
          senderId: user.user.id,
          senderName: user.user.name,
          isOwner: true,
          seq: 1,
        });
        if (kind !== "group") expect(userMessages[0]?.text).toContain("负责验收");
        expect(yield* q(`SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}'`)).toBe(
          kind === "group" ? "3" : "2",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            threadsLayer,
            settingsLayer,
            makeEnvLayer(environmentId, "测试 Node"),
            folders,
            databaseLayer,
            memoryLayer,
          ),
        ),
      );
    }),
);

it("派发文本的此前消息用发送者名称、跳过会话里已带过的消息，缺名称时回退到 ID", () => {
  const trigger = makeHubMessage(5, "user", "alice", "@Agent 继续");
  const text = ClubHubBridge.dispatchText(
    makeInputDispatchFrame({
      dispatchId: "d",
      agentId: "agent",
      senderName: "爱丽丝",
      roomKind: "group",
      message: trigger,
      contextMessages: [
        makeHubMessage(2, "user", "alice", "已带过"),
        makeHubMessage(3, "agent", "other-agent", "别的 Agent"),
        makeHubMessage(4, "user", "stranger", "没名字"),
        trigger,
      ],
      contextSenderNames: { alice: "爱丽丝", "other-agent": "助手" },
    }),
    { name: "Agent", description: "" },
    [],
    true,
    new Set([2]),
  );
  expect(text).toContain("[3 助手] 别的 Agent\n[4 user stranger] 没名字\n");
  expect(text).not.toContain("已带过");
  expect(text).toContain("爱丽丝");
  expect(text).toContain("@Agent 继续");
});

it("buildHubNodeWsEndpoint 保留 /club 子路径并转换协议为 wss/ws，并使用标准客户端全量自动配对权限", () => {
  expect(ClubHubBridge.buildHubNodeWsEndpoint("https://staging.example.test/club")).toBe(
    "wss://staging.example.test/club/ws/node",
  );
  expect(ClubHubBridge.buildHubNodeWsEndpoint("https://staging.example.test/club/")).toBe(
    "wss://staging.example.test/club/ws/node",
  );
  expect(ClubHubBridge.buildHubNodeWsEndpoint("http://127.0.0.1:18579")).toBe(
    "ws://127.0.0.1:18579/ws/node",
  );
  expect(ClubHubBridge.CLUB_HUB_AUTO_PAIRING_SCOPES).toEqual(AuthStandardClientScopes);
});

it.effect("连接在线期间在消费触发和定时间隔时都会向 Hub 续发最新配对链接", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("bridge-renew-node");
    const renewInterval = Duration.millis(250);
    const refreshPubSub = yield* PubSub.unbounded<void>();
    const registrations = yield* Queue.unbounded<{
      readonly frame: Extract<HubNodeFrame, { type: "node.register" }>;
      readonly socket: NodeWS.WebSocket;
    }>();
    const hub = yield* acquireMockNodeHub({
      onFrame: (frame, socket) => {
        if (frame.type !== "node.register") return;
        socket.send(JSON.stringify({ type: "node.registered" }));
        Queue.offerUnsafe(registrations, { frame, socket });
      },
    });
    let issued = 0;

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        ...mockBridgeOptions(hub.port),
        renewInterval,
        registrationRefreshTriggers: Stream.fromPubSub(refreshPubSub),
        resolveRegistration: () =>
          Effect.sync(() => {
            issued += 1;
            return {
              endpoints: ["http://192.168.42.21:16758"],
              pairingUrl: `http://192.168.42.21:16758/pair#token=TOKEN_${issued}`,
            };
          }),
      });
      const initial = yield* Queue.take(registrations);
      expect(initial.frame.pairingUrl).toBe("http://192.168.42.21:16758/pair#token=TOKEN_1");

      // 测试时钟保持不动，只有消费事件会触发这次补发。
      yield* PubSub.publish(refreshPubSub, undefined);
      const afterConsumption = yield* Queue.take(registrations);
      expect(afterConsumption.socket).toBe(initial.socket);
      expect(afterConsumption.frame.pairingUrl).toBe(
        "http://192.168.42.21:16758/pair#token=TOKEN_2",
      );

      yield* TestClock.adjust(renewInterval);
      const afterInterval = yield* Queue.take(registrations);
      expect(afterInterval.socket).toBe(initial.socket);
      expect(afterInterval.frame.pairingUrl).toBe("http://192.168.42.21:16758/pair#token=TOKEN_3");

      yield* Fiber.interrupt(bridge);
    }).pipe(Effect.provide(makeBridgeDeps(makeMockThreadsLayer(), environmentId, "续发测试 Mac")));
  }),
);

it.live("节点向当前 Hub 注册中继并自动签发标准配对链接，保留 HTTP 和 WebSocket 凭据", () =>
  Effect.gen(function* () {
    const { origin, query, session } = yield* acquireTestHub();
    const user = yield* Effect.promise(() => session("relay-bridge-owner"));
    const environmentId = EnvironmentId.make("relay-bridge-node");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const payload = Buffer.from([0, 255, 42]);
    let streamAborted = false;
    const local = yield* acquireMockNodeHub({
      onHttp: (request, response) => {
        if (
          request.headers.authorization !== "Bearer t3-credential" ||
          request.headers["x-club-relay"] !== "1"
        ) {
          response.writeHead(401).end();
          return;
        }
        if (request.url === "/avatars/v1/clay/clay-01.svg?version=1") {
          response.writeHead(200, { "content-type": "image/svg+xml", etag: '"svg"' }).end(svg);
          return;
        }
        if (request.url === "/api/device-hub/vendor/serve-sim/helper/sim/stream.mjpeg") {
          response.writeHead(200, {
            "content-type": "multipart/x-mixed-replace; boundary=frame",
            "cache-control": "no-store, no-transform",
          });
          response.write("--frame\r\nContent-Type: image/jpeg\r\n\r\nFIRST_FRAME\r\n");
          request.once("close", () => {
            streamAborted = true;
          });
          return;
        }
        response.writeHead(201, { "content-type": "application/octet-stream" });
        request.pipe(response);
      },
      handleProtocols: (protocols) => (protocols.has("chosen") ? "chosen" : false),
      onUpgrade: (request, socket, head, ws) => {
        if (request.url === "/api/preview-stream/ws" && request.headers.cookie === "t3=auth") {
          ws.handleUpgrade(request, socket, head, (connection) => {
            // 模拟浏览器预览服务端建连瞬间即推送 control + 首帧 JPEG。
            connection.send(JSON.stringify({ type: "control", controller: "agent" }));
            connection.send(Buffer.from([0xff, 0xd8, 0x11, 0xff, 0xd9]), { binary: true });
          });
          return;
        }
        if (request.url !== "/ws?ticket=expected" || request.headers.cookie !== "t3=auth") {
          socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        ws.handleUpgrade(request, socket, head, (connection) => {
          connection.on("message", (data, binary) => {
            connection.send(data, { binary });
            if (binary) connection.close(4001, "完成");
          });
        });
      },
    });
    const services = Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest({}).pipe(Layer.orDie),
      makeEnvLayer(environmentId, "中继电脑"),
      makeMockThreadsLayer(),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", local.port),
      }),
      makePairingAuthLayer("test-link", "pairing-test", "relay-bridge-owner", true),
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            CLUB_HUB_URL: origin + "/",
            CLUB_HUB_TOKEN: user.token,
            CLUB_HUB_NODE_ENDPOINTS: "https://manual.example.test/",
            CLUB_HUB_NODE_PAIRING_URL: "https://manual.example.test/pair#token=old",
          },
        }),
      ),
    );
    yield* Layer.build(ClubHubBridge.layer.pipe(Layer.provide(services)));
    const relay = `${origin}/api/hub/relay/${environmentId}/`;
    yield* Effect.promise(async () => {
      await expect
        .poll(() => query(`SELECT pairing_url FROM hub_nodes WHERE id = '${environmentId}'`), {
          timeout: 5000,
        })
        .toBe(relay + "pair#token=pairing-test");
      expect(
        JSON.parse(
          await query(`SELECT endpoints_json FROM hub_nodes WHERE id = '${environmentId}'`),
        ),
      ).toEqual([relay]);
      expect((await fetch(relay)).status).toBe(401);
      const headers = { authorization: "Bearer t3-credential" };
      const image = await fetch(relay + "avatars/v1/clay/clay-01.svg?version=1", { headers });
      expect(image.status).toBe(200);
      expect(image.headers.get("etag")).toBe('"svg"');
      expect(await image.text()).toBe(svg);
      const upload = await fetch(relay + "upload", { method: "POST", headers, body: payload });
      expect(upload.status).toBe(201);
      expect(Buffer.from(await upload.arrayBuffer())).toEqual(payload);

      // 持续视频流（不调用 end）经 Hub 流式中继立即可读到首帧，并在客户端断开后回收上游连接。
      const streamAbort = new AbortController();
      const streamResponse = await fetch(
        relay + "api/device-hub/vendor/serve-sim/helper/sim/stream.mjpeg",
        { headers, signal: streamAbort.signal },
      );
      expect(streamResponse.status).toBe(200);
      expect(streamResponse.headers.get("content-type")).toBe(
        "multipart/x-mixed-replace; boundary=frame",
      );
      const reader = streamResponse.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(Buffer.from(firstChunk.value!).toString()).toContain("FIRST_FRAME");
      streamAbort.abort();
      await expect.poll(() => streamAborted, { timeout: 5000 }).toBe(true);

      // 服务端建连瞬间主动推送的首批 WS 帧（浏览器预览 control + JPEG）经 Hub 中继不丢帧且保序。
      const previewSocket = new NodeWS.WebSocket(
        relay.replace("http:", "ws:") + "api/preview-stream/ws",
        { headers: { cookie: "t3=auth" } },
      );
      try {
        const received: Array<{ readonly data: Buffer; readonly binary: boolean }> = [];
        const twoFrames = new Promise<void>((resolve, reject) => {
          previewSocket.once("error", reject);
          previewSocket.on("message", (data, binary) => {
            received.push({
              data: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
              binary,
            });
            if (received.length === 2) resolve();
          });
        });
        await twoFrames;
        expect(received[0]!.binary).toBe(false);
        expect(JSON.parse(received[0]!.data.toString())).toEqual({
          type: "control",
          controller: "agent",
        });
        expect(received[1]!.binary).toBe(true);
        expect(received[1]!.data).toEqual(Buffer.from([0xff, 0xd8, 0x11, 0xff, 0xd9]));
      } finally {
        previewSocket.terminate();
      }

      const wsUrl = relay.replace("http:", "ws:") + "ws?ticket=expected";
      const rejected = new NodeWS.WebSocket(wsUrl);
      let status: number | undefined;
      rejected.on("error", () => {});
      rejected.once("unexpected-response", (request, response) => {
        status = response.statusCode;
        request.destroy();
        rejected.terminate();
      });
      await new Promise<void>((resolve) => rejected.once("close", () => resolve()));
      expect(status).toBe(401);

      const socket = new NodeWS.WebSocket(wsUrl, ["first", "chosen"], {
        headers: { cookie: "t3=auth" },
      });
      try {
        await NodeEvents.EventEmitter.once(socket, "open");
        expect(socket.protocol).toBe("chosen");
        const textReply = NodeEvents.EventEmitter.once(socket, "message");
        socket.send("网络消息");
        expect(await textReply).toEqual([Buffer.from("网络消息"), false]);
        const binaryReply = NodeEvents.EventEmitter.once(socket, "message");
        const closed = NodeEvents.EventEmitter.once(socket, "close");
        socket.send(payload);
        expect(await binaryReply).toEqual([payload, true]);
        expect(await closed).toEqual([4001, Buffer.from("完成")]);
      } finally {
        socket.terminate();
      }
    });
  }),
);

it.live(
  "本地 DM 和任务只上报新增审批及执行完成，群映射只上报审批，排除历史、普通消息和子代理",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("push-bridge");
      const dm = ThreadId.make("local-dm");
      const task = ThreadId.make("local-task");
      const mapped = ThreadId.make("club-hub:group:agent");
      const subagent = ThreadId.make("local-subagent");
      let mappedRoomId = "";
      const later = DateTime.add(DEFAULT_NOW, { seconds: 1 });
      const approvalItem = makeTurnItem(dm, {
        id: TurnItemId.make("approval-item"),
        nodeId: NodeId.make("runtime-node"),
        status: "waiting",
        type: "approval_request",
        requestId: RuntimeRequestId.make("live-request"),
        requestKind: "command",
        prompt: "**检查部署**",
      });
      const answerItem = makeTurnItem(task, {
        id: TurnItemId.make("answer-item"),
        runId: RunId.make("live-run"),
        status: "completed",
        type: "assistant_message",
        phase: "final_answer",
        messageId: MessageId.make("final-reply"),
        streaming: false,
        text: "**部署完成**",
      });
      const notices = yield* withPushBridgeHarness({
        environmentId,
        label: "推送测试电脑",
        ownerName: "push-bridge-owner",
        deviceId: "bridge-test-ios",
        pushChar: "a",
        shouldResolve: (_all, notice) =>
          notice.kind === "completed" && "threadId" in notice && notice.threadId === task,
        getThreadRecords: (threadId, fields, filter) => {
          if (fields.length === 1 && fields[0] === "messages") {
            expect(filter).toEqual({ messageIds: [MessageId.make(`msg:${answerItem.runId}`)] });
            return Effect.succeed({ messages: [] } as never);
          }
          expect(fields).toEqual(["turnItems"]);
          expect(filter).toEqual(
            threadId === task
              ? {
                  turnItemRunId: answerItem.runId,
                  turnItemTypes: ["assistant_message", "dynamic_tool"],
                }
              : { turnItemNodeIds: [approvalItem.nodeId], turnItemTypes: ["approval_request"] },
          );
          return Effect.succeed({
            turnItems:
              threadId !== task
                ? [approvalItem]
                : [
                    {
                      ...answerItem,
                      id: TurnItemId.make("commentary-item"),
                      phase: "commentary",
                      text: "先检查部署状态",
                    },
                    answerItem,
                    { ...answerItem, id: TurnItemId.make("unphased-item"), phase: undefined },
                  ],
          } as never);
        },
        getThreadShell: (threadId) =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            club:
              threadId === mapped
                ? { kind: "room", agentId: "agent", hubRoomId: mappedRoomId }
                : { kind: threadId === dm ? "dm" : "task", agentId: "agent" },
            title: threadId === dm ? "测试 Agent" : "检查部署",
            ...(threadId === task ? { taskNumber: 42 } : {}),
            ...(threadId === subagent
              ? {
                  lineage: {
                    rootThreadId: task,
                    parentThreadId: task,
                    relationshipToParent: "subagent",
                  },
                }
              : {}),
          }),
        beforeStart: ({ origin, token, events }) =>
          Effect.gen(function* () {
            mappedRoomId = (yield* createHubRoom(hubClient(origin, token), {
              kind: "group",
              name: "推送群",
              visibility: "private",
            })).id;
            yield* PubSub.publish(events, makeRunUpdatedEvent(dm, "before-connection"));
          }),
        onReady: (events) => {
          const pending = makeRuntimeRequestEvent(dm, "live-request");
          return PubSub.publishAll<OrchestrationV2DomainEvent>(events, [
            makeRuntimeRequestEvent(mapped, "group-request"),
            makeRunUpdatedEvent(mapped, "group-run"),
            makeRunUpdatedEvent(subagent, "subagent-run"),
            makeRunUpdatedEvent(dm, "before-connection", "completed", {
              occurredAt: later,
              payloadAt: DEFAULT_NOW,
            }),
            {
              type: "message.updated",
              id: EventId.make("ordinary-update"),
              threadId: dm,
              occurredAt: DEFAULT_NOW,
              payload: {
                id: MessageId.make("ordinary-message"),
                threadId: dm,
                runId: null,
                nodeId: null,
                role: "user",
                createdBy: "user",
                creationSource: "mobile",
                text: "普通消息",
                attachments: [],
                streaming: false,
                createdAt: DEFAULT_NOW,
                updatedAt: DEFAULT_NOW,
              },
            },
            pending,
            pending,
            { ...pending, id: EventId.make("same-request-new-event") },
            makeRunUpdatedEvent(task, "live-run"),
          ]);
        },
      });
      expect(notices).toHaveLength(3);
      expect(notices).toEqual(
        expect.arrayContaining([
          // 群聊映射线程的运行时审批卡仅在本机线程可见，点开直达本机线程。
          expect.objectContaining({ kind: "approval", environmentId, threadId: mapped }),
          expect.objectContaining({
            kind: "approval",
            environmentId,
            threadId: dm,
            title: "测试 Agent",
            body: "检查部署",
            sender: expect.objectContaining({ id: "agent:agent", name: "测试 Agent" }),
          }),
          expect.objectContaining({
            kind: "completed",
            environmentId,
            threadId: task,
            title: "#42 检查部署",
            body: "部署完成",
          }),
        ]),
      );
    }),
);

it.live(
  "群聊映射线程的提问直接回给 Agent 改用文字提问、不打扰 Owner；审批期间房间显示等待 Owner 处理（#2719）",
  () =>
    Effect.gen(function* () {
      const notices: PushNotice[] = [];
      const mapped = ThreadId.make("club-hub:group:agent");
      const activeRunId = RunId.make("mapped-run");
      let mappedRoomId = "";
      const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const subscribed = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<unknown>();
      const questionItem = makeTurnItem(mapped, {
        id: TurnItemId.make("question-item"),
        runId: activeRunId,
        nodeId: NodeId.make("runtime-node"),
        status: "waiting",
        type: "user_input_request",
        requestId: RuntimeRequestId.make("question"),
        questions: [
          {
            id: "scope",
            header: "范围",
            question: "先做哪一期？",
            options: [{ label: "一期", description: "先做租约" }],
          },
        ],
      });
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.unwrap(
          PubSub.subscribe(events).pipe(
            Effect.tap(() => Deferred.succeed(subscribed, undefined)),
            Effect.map(Stream.fromSubscription),
          ),
        ),
        getThreadRecords: () => Effect.succeed({ turnItems: [questionItem] } as never),
        getThreadShell: (threadId) =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            activeRunId,
            club: { kind: "room", agentId: "agent", hubRoomId: mappedRoomId },
          }),
        dispatch: (command) =>
          Deferred.succeed(answered, command).pipe(Effect.as({ sequence: 1 } as never)),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { origin, port, query, session } = yield* acquireTestHub({
            apnsSender: async (_target, notice) => {
              notices.push(notice);
            },
          });
          const user = yield* Effect.promise(() => session("question-bridge-owner"));
          yield* registerIosPushDevice(origin, user.token, "question-bridge-ios", "b");
          const bridge = yield* ClubHubBridge.start({ url: origin, token: user.token });
          yield* Deferred.await(subscribed);
          yield* Effect.promise(() =>
            expect
              .poll(() => query("SELECT status FROM hub_agents WHERE id = 'agent'"))
              .toBe("online"),
          );
          mappedRoomId = (yield* createHubRoom(hubClient(origin, user.token), {
            kind: "group",
            name: "提问群",
            visibility: "private",
            members: [{ actorKind: "agent", actorId: "agent" }],
          })).id;
          const socket = yield* Effect.promise(() => openSocket(port, user.token));
          yield* Effect.promise(() => socket.sync());

          yield* PubSub.publish(events, makeRuntimeRequestEvent(mapped, "approval", "command"));
          const waiting = yield* Effect.promise(() =>
            socket.next("stream.delta", (frame) => frame.roomId === mappedRoomId),
          );
          expect(waiting.status).toBe("等待 Owner 处理权限请求…");

          // 审批通过后房间状态切回「运行中…」。
          yield* PubSub.publish(
            events,
            makeRuntimeRequestEvent(mapped, "approval", "command", {
              eventId: "event:approval-resolved",
              status: "resolved",
            }),
          );
          const resumed = yield* Effect.promise(() =>
            socket.next(
              "stream.delta",
              (frame) => frame.roomId === mappedRoomId && frame.status === "运行中…",
            ),
          );
          expect(resumed.status).toBe("运行中…");

          yield* PubSub.publish(events, makeRuntimeRequestEvent(mapped, "question", "user_input"));
          expect(yield* Deferred.await(answered)).toMatchObject({
            type: "runtime-request.respond",
            threadId: mapped,
            requestId: "question",
            answers: { scope: expect.stringContaining("请把问题和选项直接写进本轮回复") },
          });

          // 节点异常断开时，Hub 自动广播 done: true 清理该离线 Agent 的活跃流式态，避免残留幽灵提示。
          yield* Fiber.interrupt(bridge);
          const cleared = yield* Effect.promise(() =>
            socket.next(
              "stream.delta",
              (frame) => frame.roomId === mappedRoomId && frame.done === true,
            ),
          );
          expect(cleared.agentId).toBe("agent");
          yield* Effect.promise(() => socket.close());
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              threadsLayer,
              makeEnvLayer("question-bridge", "提问测试电脑"),
              SqlitePersistence.layerMemory,
              makeAgentSettingsLayer("agent", "提问 Agent", {
                modelSelection: CLAUDE_MODEL_SELECTION,
                defaultProjectId: null,
              }),
            ),
          ),
        ),
      );
      // 只有审批推送给 Owner；提问已直接回给 Agent，不再推送。
      expect(notices).toEqual([expect.objectContaining({ kind: "approval", threadId: mapped })]);
    }),
);

it.live("群任务中协作者的提问继续推送给 Owner，且多协作者并存审批时处理单个不提前切回运行中", () =>
  Effect.gen(function* () {
    const notices: PushNotice[] = [];
    const dispatches: unknown[] = [];
    const hubTask = ThreadId.make("club-hub:task-multi:agent");
    const participantA = ThreadId.make("club-participant:task-multi:kobe");
    const participantB = ThreadId.make("club-participant:task-multi:helper");
    const activeRunId = RunId.make("hub-task-run");
    let taskRoomId = "";
    let pendingA: {
      readonly id: RuntimeRequestId;
      readonly kind: "command";
      readonly createdAt: DateTime.Utc;
    } | null = {
      id: RuntimeRequestId.make("req-a"),
      kind: "command",
      createdAt: DateTime.nowUnsafe(),
    };
    let pendingB: {
      readonly id: RuntimeRequestId;
      readonly kind: "command";
      readonly createdAt: DateTime.Utc;
    } | null = {
      id: RuntimeRequestId.make("req-b"),
      kind: "command",
      createdAt: DateTime.nowUnsafe(),
    };
    let failSnapshotReads = false;
    const snapshotFailed = yield* Deferred.make<void>();
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const subscribed = yield* Deferred.make<void>();
    const makeShell = (threadId: ThreadId) => {
      if (threadId === participantA) {
        return {
          ...liveThreadShell(threadId),
          title: "Kobe",
          activeRunId,
          pendingRuntimeRequest: pendingA,
          club: { kind: "participant" as const, agentId: "kobe", sourceThreadId: hubTask },
        };
      }
      if (threadId === participantB) {
        return {
          ...liveThreadShell(threadId),
          title: "Helper",
          activeRunId,
          pendingRuntimeRequest: pendingB,
          club: { kind: "participant" as const, agentId: "helper", sourceThreadId: hubTask },
        };
      }
      return {
        ...liveThreadShell(threadId),
        title: "联调任务",
        activeRunId,
        pendingRuntimeRequest: null,
        club: { kind: "task" as const, agentId: "agent", hubRoomId: taskRoomId },
      };
    };
    const questionItem = makeTurnItem(participantA, {
      id: TurnItemId.make("participant-q-item"),
      runId: activeRunId,
      nodeId: NodeId.make("runtime-node"),
      status: "waiting",
      type: "user_input_request",
      requestId: RuntimeRequestId.make("req-q"),
      questions: [
        {
          id: "confirm",
          header: "确认",
          question: "是否继续发布？",
          options: [{ label: "继续", description: "执行发布" }],
        },
      ],
    });
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.unwrap(
        PubSub.subscribe(events).pipe(
          Effect.tap(() => Deferred.succeed(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
      getThreadRecords: () => Effect.succeed({ turnItems: [questionItem] } as never),
      getThreadShell: (threadId) => Effect.succeed(makeShell(threadId)),
      getShellSnapshot: () =>
        failSnapshotReads
          ? Deferred.succeed(snapshotFailed, undefined).pipe(
              Effect.andThen(Effect.fail(new Error("snapshot unavailable") as never)),
            )
          : Effect.succeed({
              snapshotSequence: 1,
              updatedAt: DateTime.nowUnsafe(),
              projects: [],
              threads: [makeShell(hubTask), makeShell(participantA), makeShell(participantB)],
            } as never),
      dispatch: (command) => {
        dispatches.push(command);
        return Effect.succeed({ sequence: 1 } as never);
      },
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { origin, port, query, session } = yield* acquireTestHub({
          apnsSender: async (_target, notice) => {
            notices.push(notice);
          },
        });
        const user = yield* Effect.promise(() => session("hub-task-multi-owner"));
        yield* registerIosPushDevice(origin, user.token, "hub-task-multi-ios", "b");
        const bridge = yield* ClubHubBridge.start({ url: origin, token: user.token });
        yield* Deferred.await(subscribed);
        yield* Effect.promise(() =>
          expect
            .poll(() => query("SELECT status FROM hub_agents WHERE id = 'agent'"))
            .toBe("online"),
        );
        const parentGroup = yield* createHubRoom(hubClient(origin, user.token), {
          kind: "group",
          name: "联调群",
          visibility: "private",
          members: [{ actorKind: "agent", actorId: "agent" }],
        });
        taskRoomId = (yield* createHubRoom(hubClient(origin, user.token), {
          kind: "task",
          name: "联调任务",
          parentRoomId: parentGroup.id,
          assigneeAgentId: "agent",
          body: "请执行联调",
          requestId: "hub-task-multi-req",
        })).id;
        const socket = yield* Effect.promise(() => openSocket(port, user.token));
        yield* Effect.promise(() => socket.sync());

        // 1. 协作者的 user_input 不走群聊文字提问回退，直接推送给 Owner。
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(participantA, "req-q", "user_input", {
            eventId: "ev:p-q",
          }),
        );
        yield* Effect.promise(() =>
          expect
            .poll(() =>
              notices.some(
                (notice) =>
                  notice.kind === "approval" && "threadId" in notice && notice.threadId === hubTask,
              ),
            )
            .toBe(true),
        );
        expect(dispatches).toEqual([]);

        // 2. 快照读取失败时处理 participantA，不误切回「运行中…」；快照恢复后仍保持「等待 Owner 处理权限请求…」。
        failSnapshotReads = true;
        pendingA = null;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(participantA, "req-a", "command", {
            eventId: "ev:p-a-resolved-fail-snap",
            status: "resolved",
          }),
        );
        yield* Deferred.await(snapshotFailed);
        failSnapshotReads = false;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(participantA, "req-a", "command", {
            eventId: "ev:p-a-resolved",
            status: "resolved",
          }),
        );
        const stillWaiting = yield* Effect.promise(() =>
          socket.next("stream.delta", (frame) => frame.roomId === taskRoomId),
        );
        expect(stillWaiting.status).toBe("等待 Owner 处理权限请求…");

        // 3. participantB 也处理完毕后才切回「运行中…」。
        pendingB = null;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(participantB, "req-b", "command", {
            eventId: "ev:p-b-resolved",
            status: "resolved",
          }),
        );
        const resumed = yield* Effect.promise(() =>
          socket.next(
            "stream.delta",
            (frame) => frame.roomId === taskRoomId && frame.status === "运行中…",
          ),
        );
        expect(resumed.status).toBe("运行中…");

        yield* Fiber.interrupt(bridge);
        yield* Effect.promise(() => socket.close());
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            threadsLayer,
            makeEnvLayer("hub-task-multi", "联调测试电脑"),
            SqlitePersistence.layerMemory,
            makeAgentSettingsLayer("agent", "主控 Agent", {
              modelSelection: CLAUDE_MODEL_SELECTION,
              defaultProjectId: null,
            }),
          ),
        ),
      ),
    );
  }),
);

it.live(
  "推送通知覆盖提问/失败/意外中断/私聊回复，后台或 Monitor 进行中暂缓完成并在结束后补发，且有私聊来源的任务不重复推送",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-push-precision");
      const dm = ThreadId.make("club-dm-precision");
      const dmTask = ThreadId.make("club-task-from-dm");
      const standaloneTask = ThreadId.make("club-task-standalone");
      const busyTask = ThreadId.make("club-task-busy");
      const monitorTask = ThreadId.make("club-task-monitor");
      const crashedTask = ThreadId.make("club-task-crashed");
      const stoppedTask = ThreadId.make("club-task-stopped");
      const dmSubagent = ThreadId.make("club-dm-subagent");
      const taskParticipant = ThreadId.make("club-participant:club-task-standalone:kobe");
      let monitorShellReads = 0;
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe("2026-11-27T01:00:00.000Z");

      const makeRun = (
        threadId: ThreadId,
        id: string,
        status: "completed" | "failed" | "interrupted",
      ) =>
        makeRunUpdatedEvent(threadId, id, status, {
          occurredAt: now,
          providerInstanceId,
          rootNodeId: NodeId.make(`node:${id}`),
        });

      const questionItem = makeTurnItem(
        standaloneTask,
        {
          id: TurnItemId.make("item:question"),
          runId: RunId.make("run:q"),
          nodeId: NodeId.make("node:q"),
          status: "running",
          type: "user_input_request",
          requestId: RuntimeRequestId.make("req:q"),
          questions: [{ id: "q1", header: "确认", question: "是否继续发布？", options: [] }],
        },
        now,
      );
      const errorItem = makeTurnItem(
        standaloneTask,
        {
          id: TurnItemId.make("item:err"),
          runId: RunId.make("run:fail"),
          nodeId: NodeId.make("node:fail"),
          ordinal: 2,
          status: "failed",
          completedAt: now,
          type: "error",
          failure: { class: "unknown", code: null, message: "CI 构建失败", retryable: false },
        },
        now,
      );
      const dmTaskReplyItem = makeTurnItem(
        dmTask,
        {
          id: TurnItemId.make("item:dm-task-reply"),
          runId: RunId.make("run:from-dm"),
          nodeId: NodeId.make("node:from-dm"),
          status: "completed",
          completedAt: now,
          type: "assistant_message",
          phase: "final_answer",
          messageId: MessageId.make("msg:dm-task-reply"),
          text: "UAT 已就绪。",
          streaming: false,
        },
        now,
      );

      const participantApprovalItem = makeTurnItem(
        taskParticipant,
        {
          id: TurnItemId.make("item:participant-approval"),
          runId: RunId.make("run:participant-approval"),
          nodeId: NodeId.make("node:participant-approval"),
          status: "running",
          type: "approval_request",
          requestId: RuntimeRequestId.make("req:participant-approval"),
          requestKind: "command",
          prompt: "rm -rf /tmp/demo",
        },
        now,
      );
      const notices = yield* withPushBridgeHarness({
        environmentId,
        label: "精准推送测试机",
        ownerName: "push-precision-owner",
        deviceId: "precision-ios",
        pushChar: "b",
        shouldResolve: (all) => all.length >= 8,
        getThreadRecords: (threadId, _tables, filters) => {
          if (
            threadId === taskParticipant &&
            filters?.turnItemTypes?.includes("approval_request")
          ) {
            return Effect.succeed({ turnItems: [participantApprovalItem] } as never);
          }
          if (filters?.turnItemTypes?.includes("user_input_request")) {
            return Effect.succeed({ turnItems: [questionItem] } as never);
          }
          if (filters?.turnItemTypes?.includes("error")) {
            return Effect.succeed({ turnItems: [errorItem] } as never);
          }
          if (threadId === dmTask && filters?.turnItemTypes?.includes("assistant_message")) {
            return Effect.succeed({ turnItems: [dmTaskReplyItem] } as never);
          }
          if (threadId === dm && filters?.turnItemTypes?.includes("assistant_message")) {
            return Effect.succeed({
              turnItems: [{ ...dmTaskReplyItem, threadId: dm, text: "好的，**已经安排**。" }],
            } as never);
          }
          if (threadId === monitorTask && filters?.turnItemTypes?.includes("assistant_message")) {
            return Effect.succeed({
              turnItems: [
                {
                  ...dmTaskReplyItem,
                  threadId: monitorTask,
                  runId: RunId.make("run:monitor"),
                  text: "后台检查已完成。",
                },
              ],
            } as never);
          }
          if (
            threadId === stoppedTask &&
            filters?.turnItemTypes?.includes("run_interrupt_request")
          ) {
            return Effect.succeed({
              turnItems: [
                {
                  ...dmTaskReplyItem,
                  threadId: stoppedTask,
                  type: "run_interrupt_request",
                  message: "User stopped",
                },
              ],
            } as never);
          }
          return Effect.succeed({ turnItems: [] } as never);
        },
        getThreadShell: (threadId) =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            ...(threadId === dmSubagent
              ? {
                  lineage: {
                    parentThreadId: dm,
                    relationshipToParent: "subagent" as const,
                    rootThreadId: dm,
                  },
                }
              : {}),
            club:
              threadId === dmSubagent
                ? undefined
                : threadId === taskParticipant
                  ? {
                      kind: "participant" as const,
                      agentId: "agent",
                      sourceThreadId: standaloneTask,
                    }
                  : threadId === dm
                    ? { kind: "dm" as const, agentId: "agent" }
                    : threadId === dmTask
                      ? { kind: "task" as const, agentId: "agent", sourceThreadId: dm }
                      : { kind: "task" as const, agentId: "agent" },
            title: threadId === dm ? "大管家" : threadId === taskParticipant ? "Kobe" : "部署任务",
            ...(threadId === busyTask
              ? { pendingBackgroundTasks: [{ kind: "subagent" as const, taskId: "bg-1" }] }
              : {}),
            // 前三次读取（完成、首次后台变化、补发复查）Monitor 仍在跑，之后结束。
            ...(threadId === monitorTask
              ? {
                  activeRunId: null,
                  latestRunId: RunId.make("run:monitor"),
                  pendingBackgroundTasks:
                    ++monitorShellReads <= 3
                      ? [{ kind: "monitor" as const, taskId: "monitor-1" }]
                      : [],
                }
              : {}),
          }),
        onReady: (events) =>
          PubSub.publishAll<OrchestrationV2DomainEvent>(events, [
            // 后台子任务未结束 -> 抑制
            makeRun(busyTask, "run:busy", "completed"),
            // 有私聊来源的普通任务仍正常走任务自身推送（不再向 DM 广播假助手消息）
            makeRun(dmTask, "run:from-dm", "completed"),
            // 独立任务的提问 -> 走 approval 通道
            makeRuntimeRequestEvent(standaloneTask, "req:q", "user_input", {
              eventId: "ev:q",
              runId: "run:q",
              nodeId: "node:q",
              providerInstanceId,
              at: now,
            }),
            // 子代理卡在提问上 -> 按所属私聊推送
            makeRuntimeRequestEvent(dmSubagent, "req:q", "user_input", {
              eventId: "ev:sub-q",
              runId: "run:sub-q",
              nodeId: "node:q",
              providerInstanceId,
              at: now,
            }),
            // 协作 Agent（participant）的完成不单独推，但命令审批按所属任务推送并带上协作 Agent 名称
            makeRun(taskParticipant, "run:participant-done", "completed"),
            makeRuntimeRequestEvent(taskParticipant, "req:participant-approval", "command", {
              eventId: "ev:participant-approval",
              runId: "run:participant-approval",
              nodeId: "node:participant-approval",
              providerInstanceId,
              at: now,
            }),
            // 独立任务失败 -> 推送失败通知
            makeRun(standaloneTask, "run:fail", "failed"),
            // 私聊回复按私聊消息推送
            makeRun(dm, "run:dm", "completed"),
            // 用户自己停止的不推，意外中断推「已中断」
            makeRun(stoppedTask, "run:stopped", "interrupted"),
            makeRun(crashedTask, "run:crashed", "interrupted"),
            // Monitor 仍在跑时暂缓完成推送，后台清空后补发一次
            makeRun(monitorTask, "run:monitor", "completed"),
            {
              type: "provider-thread.updated",
              id: EventId.make("ev:monitor-still-running"),
              threadId: monitorTask,
              occurredAt: now,
              payload: {} as never,
            },
            // 后台结束不一定伴随 provider-thread 更新：线程沉淀、PR 盯办结束同样触发补发。
            {
              type: "thread.settled",
              id: EventId.make("ev:monitor-ended"),
              threadId: monitorTask,
              occurredAt: now,
              payload: {} as never,
            },
            {
              type: "thread.pull-request-synced",
              id: EventId.make("ev:monitor-ended-again"),
              threadId: monitorTask,
              occurredAt: now,
              payload: {} as never,
            },
          ]),
      });

      expect(notices).toHaveLength(8);
      expect(notices).toEqual(
        expect.arrayContaining([
          {
            kind: "message",
            environmentId,
            threadId: dm,
            title: "大管家",
            body: "好的，已经安排。",
            sender: { id: "agent:agent", name: "大管家" },
          },
          expect.objectContaining({
            kind: "completed",
            threadId: crashedTask,
            subtitle: "Agent 已中断",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: monitorTask,
            body: "后台检查已完成。",
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: dmSubagent,
            title: "大管家",
            body: "是否继续发布？",
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: standaloneTask,
            body: "是否继续发布？",
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: standaloneTask,
            title: "部署任务",
            subtitle: "Kobe · 待审批 · 执行命令",
            body: "rm -rf /tmp/demo",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: standaloneTask,
            subtitle: "Agent 执行失败",
            body: "CI 构建失败",
          }),
          expect.objectContaining({ kind: "completed", threadId: dmTask, body: "UAT 已就绪。" }),
        ]),
      );
    }),
);

it.live(
  "异步确认卡与密钥卡即时走审批通道推送并按 confirmId 去重，同轮 30 秒内未处理则合并完成推送，已处理或超时仍补推最终回复",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("push-confirm-node");
      const dmFast = ThreadId.make("dm-confirm-fast");
      const dmSlow = ThreadId.make("dm-confirm-slow");
      const dmAnswered = ThreadId.make("dm-confirm-answered");
      const secretTask = ThreadId.make("task-secret-req");
      const now = DateTime.makeUnsafe("2026-12-17T11:55:07.000Z");
      const in5s = DateTime.makeUnsafe("2026-12-17T11:55:12.000Z");
      const in45s = DateTime.makeUnsafe("2026-12-17T11:55:52.000Z");
      const futureExpiry = "2026-12-18T11:55:07.000Z";
      const pastExpiry = "2026-12-17T10:00:00.000Z";

      const makeConfirmEvent = (
        threadId: ThreadId,
        id: string,
        confirmId: string,
        runId: RunId | null,
        confirmStatus: "pending" | "executed",
        title: string,
        at: DateTime.Utc,
        expiresAt = futureExpiry,
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`ev:${id}:${confirmStatus}:${DateTime.toEpochMillis(at)}`),
        threadId,
        ...(runId === null ? {} : { runId, nodeId: NodeId.make(`node:${runId}`) }),
        occurredAt: at,
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(id),
          threadId,
          runId,
          nodeId: runId === null ? null : NodeId.make(`node:${runId}`),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: confirmStatus === "pending" ? "waiting" : "completed",
          title,
          startedAt: at,
          completedAt: confirmStatus === "pending" ? null : at,
          updatedAt: at,
          type: "club_confirm_request",
          detail: "明细",
          confirmStatus,
          confirmId,
          expiresAt,
        },
      });

      const makeCompletedRun = (
        threadId: ThreadId,
        runId: RunId,
        at: DateTime.Utc,
      ): OrchestrationV2DomainEvent =>
        makeRunUpdatedEvent(threadId, runId, "completed", {
          occurredAt: at,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          rootNodeId: NodeId.make(`node:${runId}`),
        });

      const notices = yield* withPushBridgeHarness({
        environmentId,
        label: "确认卡推送测试机",
        ownerName: "push-confirm-owner",
        deviceId: "confirm-ios",
        pushChar: "c",
        shouldResolve: (all) => all.length >= 6,
        getThreadRecords: (threadId, _tables, filters) => {
          if (filters?.turnItemTypes?.includes("assistant_message")) {
            return Effect.succeed({
              turnItems: [
                makeTurnItem(
                  threadId,
                  {
                    id: TurnItemId.make(`reply:${threadId}`),
                    runId:
                      threadId === dmSlow
                        ? RunId.make("run:slow")
                        : threadId === dmAnswered
                          ? RunId.make("run:answered")
                          : RunId.make("run:fast"),
                    nodeId: NodeId.make("node:reply"),
                    status: "completed",
                    completedAt: in45s,
                    type: "assistant_message",
                    phase: "final_answer",
                    messageId: MessageId.make(`msg-reply:${threadId}`),
                    text: `最终回复:${threadId}`,
                    streaming: false,
                  },
                  in45s,
                ),
              ],
            } as never);
          }
          return Effect.succeed({ turnItems: [] } as never);
        },
        getThreadShell: (threadId) =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            club:
              threadId === secretTask
                ? { kind: "task" as const, agentId: "agent" }
                : { kind: "dm" as const, agentId: "agent" },
            title: threadId === secretTask ? "发布密钥任务" : "A酱",
          }),
        onReady: (events) =>
          PubSub.publishAll<OrchestrationV2DomainEvent>(events, [
            // 1) 主卡 + 镜像卡（同 confirmId）+ 5 秒内 run 完成：只推 1 条确认卡，合并完成推送
            makeConfirmEvent(
              dmFast,
              "club-confirm:c-fast:primary",
              "c-fast",
              RunId.make("run:fast"),
              "pending",
              "批量验收 10 个任务？",
              now,
            ),
            makeConfirmEvent(
              dmFast,
              "club-confirm:c-fast:mirror:0",
              "c-fast",
              null,
              "pending",
              "批量验收 10 个任务？",
              now,
            ),
            makeCompletedRun(dmFast, RunId.make("run:fast"), in5s),

            // 2) 已过期的确认卡：不推送
            makeConfirmEvent(
              dmFast,
              "club-confirm:c-expired:primary",
              "c-expired",
              RunId.make("run:expired"),
              "pending",
              "已过期确认卡",
              now,
              pastExpiry,
            ),

            // 3) 45 秒后才完成的 run（超出 30s 合并窗）：确认卡 + 最终回复各推 1 条
            makeConfirmEvent(
              dmSlow,
              "club-confirm:c-slow:primary",
              "c-slow",
              RunId.make("run:slow"),
              "pending",
              "慢轮确认卡？",
              now,
            ),
            makeCompletedRun(dmSlow, RunId.make("run:slow"), in45s),

            // 4) 5 秒内用户已点完确认卡后 run 结束：确认卡 + 最终回复各推 1 条
            makeConfirmEvent(
              dmAnswered,
              "club-confirm:c-ans:primary",
              "c-ans",
              RunId.make("run:answered"),
              "pending",
              "已点确认卡？",
              now,
            ),
            makeConfirmEvent(
              dmAnswered,
              "club-confirm:c-ans:primary",
              "c-ans",
              RunId.make("run:answered"),
              "executed",
              "已点确认卡？",
              in5s,
            ),
            makeCompletedRun(dmAnswered, RunId.make("run:answered"), in5s),

            // 5) secret_request 等待用户输入密钥：走 approval 通道推送
            {
              id: EventId.make("ev:secret:1"),
              threadId: secretTask,
              runId: RunId.make("run:secret"),
              nodeId: NodeId.make("node:secret"),
              occurredAt: now,
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make("secret:1"),
                threadId: secretTask,
                runId: RunId.make("run:secret"),
                nodeId: NodeId.make("node:secret"),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "secret_request",
                label: "GitHub Token",
                reason: "需要拉取私有仓库",
                secretStatus: "pending",
              },
            },
          ]),
      });

      expect(notices).toHaveLength(6);
      expect(notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "approval",
            threadId: dmFast,
            subtitle: "需要你确认",
            body: "批量验收 10 个任务？",
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: dmSlow,
            subtitle: "需要你确认",
            body: "慢轮确认卡？",
          }),
          expect.objectContaining({
            kind: "message",
            threadId: dmSlow,
            body: `最终回复:${dmSlow}`,
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: dmAnswered,
            subtitle: "需要你确认",
            body: "已点确认卡？",
          }),
          expect.objectContaining({
            kind: "message",
            threadId: dmAnswered,
            body: `最终回复:${dmAnswered}`,
          }),
          expect.objectContaining({
            kind: "approval",
            threadId: secretTask,
            subtitle: "需要你提供密钥",
            body: "GitHub Token",
          }),
        ]),
      );
    }),
);

it.live(
  "私下协作无可见产出与空公开轮次跳过完成推送；publish/dispatch 推送真实正文，不误伤失败与正常完成",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-push-visibility");
      const task = ThreadId.make("club-task-visibility");
      const now = DateTime.makeUnsafe("2026-12-21T10:00:00.000Z");
      const providerInstanceId = ProviderInstanceId.make("antigravity");

      const privateSilentRun = RunId.make("run:private-silent");
      const privateStrayAssistantRun = RunId.make("run:private-stray");
      const privatePublishRun = RunId.make("run:private-publish");
      const publicEmptyRun = RunId.make("run:public-empty");
      const publicDispatchRun = RunId.make("run:public-dispatch");
      const publicImagesOnlyRun = RunId.make("run:public-images-only");
      const privateFailedRun = RunId.make("run:private-failed");
      const publicNormalRun = RunId.make("run:public-normal");

      const makeTriggerMessage = (
        runId: RunId,
        context?: {
          readonly clubAgentInput?: {
            readonly senderName: string;
            readonly requiresReply: boolean;
            readonly publicReply?: boolean;
          };
        },
      ) => ({
        id: MessageId.make(`msg:${runId}`),
        threadId: task,
        runId,
        nodeId: null,
        role: "user" as const,
        createdBy: context?.clubAgentInput ? ("agent" as const) : ("user" as const),
        creationSource: context?.clubAgentInput ? ("mcp" as const) : ("mobile" as const),
        text: "触发输入",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(context ? { context: { version: 1 as const, records: [], ...context } } : {}),
      });

      const messagesById = new Map<MessageId, ReturnType<typeof makeTriggerMessage>>([
        [
          MessageId.make(`msg:${privateSilentRun}`),
          makeTriggerMessage(privateSilentRun, {
            clubAgentInput: { senderName: "Kobe", requiresReply: true },
          }),
        ],
        [
          MessageId.make(`msg:${privateStrayAssistantRun}`),
          makeTriggerMessage(privateStrayAssistantRun, {
            clubAgentInput: { senderName: "Kobe", requiresReply: false },
          }),
        ],
        [
          MessageId.make(`msg:${privatePublishRun}`),
          makeTriggerMessage(privatePublishRun, {
            clubAgentInput: { senderName: "Kobe", requiresReply: true },
          }),
        ],
        [
          MessageId.make(`msg:${privateFailedRun}`),
          makeTriggerMessage(privateFailedRun, {
            clubAgentInput: { senderName: "Kobe", requiresReply: true },
          }),
        ],
        [MessageId.make(`msg:${publicEmptyRun}`), makeTriggerMessage(publicEmptyRun)],
        [MessageId.make(`msg:${publicDispatchRun}`), makeTriggerMessage(publicDispatchRun)],
        [MessageId.make(`msg:${publicImagesOnlyRun}`), makeTriggerMessage(publicImagesOnlyRun)],
        [MessageId.make(`msg:${publicNormalRun}`), makeTriggerMessage(publicNormalRun)],
      ]);

      const notices = yield* withPushBridgeHarness({
        environmentId,
        label: "可见产出推送测试机",
        ownerName: "push-visibility-owner",
        deviceId: "visibility-ios",
        pushChar: "d",
        shouldResolve: (all) =>
          all.length >= 5 &&
          all.some(
            (notice) =>
              notice.kind === "completed" &&
              "body" in notice &&
              notice.body === "全部验收完成，可合并。",
          ),
        getThreadRecords: (_threadId, fields, filter) => {
          const requestedFields: ReadonlyArray<string> = fields;
          if (requestedFields.includes("messages")) {
            const ids = filter?.messageIds ?? [];
            return Effect.succeed({
              messages: ids.flatMap((id) => {
                const msg = messagesById.get(id);
                return msg ? [msg] : [];
              }),
            } as never);
          }
          if (requestedFields.includes("plans")) {
            return Effect.succeed({ plans: [] } as never);
          }
          if (filter?.turnItemTypes?.includes("error")) {
            return Effect.succeed({
              turnItems: [
                makeTurnItem(
                  task,
                  {
                    id: TurnItemId.make("item:private-fail"),
                    runId: privateFailedRun,
                    status: "failed",
                    type: "error",
                    failure: {
                      class: "unknown",
                      code: null,
                      message: "私下轮次执行异常",
                      retryable: false,
                    },
                  },
                  now,
                ),
              ],
            } as never);
          }
          const runId = filter?.turnItemRunId;
          const allowAssistant = filter?.turnItemTypes?.includes("assistant_message") ?? true;
          if (runId === privateSilentRun) {
            return Effect.succeed({
              turnItems: [
                makeTurnItem(
                  task,
                  {
                    id: TurnItemId.make("item:private-send"),
                    runId,
                    status: "completed",
                    type: "dynamic_tool",
                    toolName: "club_message_agent",
                    input: {
                      action: "send",
                      target: "kobe",
                      note: "私下说明",
                      requiresReply: true,
                    },
                    output: { messageId: "msg:private-send-1", target: "Kobe" },
                  },
                  now,
                ),
              ],
            } as never);
          }
          if (runId === privateStrayAssistantRun) {
            return Effect.succeed({
              turnItems: allowAssistant
                ? [
                    makeTurnItem(
                      task,
                      {
                        id: TurnItemId.make("item:private-stray-assistant"),
                        runId,
                        status: "completed",
                        type: "assistant_message",
                        phase: "final_answer",
                        messageId: MessageId.make("msg:private-stray-assistant"),
                        text: "不应泄露的私下回复",
                        streaming: false,
                      },
                      now,
                    ),
                  ]
                : [],
            } as never);
          }
          if (runId === privatePublishRun) {
            return Effect.succeed({
              turnItems: [
                makeTurnItem(
                  task,
                  {
                    id: TurnItemId.make("item:private-publish"),
                    runId,
                    status: "completed",
                    type: "dynamic_tool",
                    toolName: "mcp__club__club_message_agent",
                    input: { action: "publish", text: "**最终结论**：推送门禁已修复。" },
                    output: { messageId: "msg:published-1" },
                  },
                  now,
                ),
              ],
            } as never);
          }
          if (runId === publicDispatchRun) {
            return Effect.succeed({
              turnItems: [
                makeTurnItem(
                  task,
                  {
                    id: TurnItemId.make("item:public-dispatch"),
                    runId,
                    status: "completed",
                    type: "dynamic_tool",
                    toolName: "club.club_message_agent",
                    input: { action: "dispatch", targets: ["kobe"], text: "请 Kobe 审计改动。" },
                    output: { messageId: "msg:dispatched-1" },
                  },
                  now,
                ),
              ],
            } as never);
          }
          if (runId === publicImagesOnlyRun) {
            return Effect.succeed({
              turnItems: allowAssistant
                ? [
                    makeTurnItem(
                      task,
                      {
                        id: TurnItemId.make("item:public-images-only"),
                        runId,
                        status: "completed",
                        type: "assistant_message",
                        phase: "final_answer",
                        messageId: MessageId.make("msg:public-images-only"),
                        text: "![图1](/tmp/a.png)\n![图2](/tmp/b.png)",
                        streaming: false,
                      },
                      now,
                    ),
                  ]
                : [],
            } as never);
          }
          if (runId === publicNormalRun) {
            return Effect.succeed({
              turnItems: allowAssistant
                ? [
                    makeTurnItem(
                      task,
                      {
                        id: TurnItemId.make("item:public-normal"),
                        runId,
                        status: "completed",
                        type: "assistant_message",
                        phase: "final_answer",
                        messageId: MessageId.make("msg:public-normal"),
                        text: "全部验收完成，可合并。",
                        streaming: false,
                      },
                      now,
                    ),
                  ]
                : [],
            } as never);
          }
          return Effect.succeed({ turnItems: [] } as never);
        },
        getThreadShell: (threadId) =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            club: { kind: "task" as const, agentId: "agent" },
            title: "修复推送门禁",
            taskNumber: 236,
          }),
        onReady: (events) =>
          PubSub.publishAll<OrchestrationV2DomainEvent>(events, [
            // 1) 私下协作仅调 send，无可见产出 -> 跳过
            makeRunUpdatedEvent(task, privateSilentRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 2) 私下协作即便有残留 assistant_message，无公开工具产出 -> 跳过
            makeRunUpdatedEvent(task, privateStrayAssistantRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 3) 私下协作调 publish -> 推送真实发布正文
            makeRunUpdatedEvent(task, privatePublishRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 4) 普通公开轮次无任何可见产出（如 send finish=true 屏蔽了回复）-> 跳过
            makeRunUpdatedEvent(task, publicEmptyRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 5) 公开轮次调 dispatch（无 assistant_message）-> 推送真实派活正文
            makeRunUpdatedEvent(task, publicDispatchRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 6) 仅多张本地图片（剥离后仅剩换行）-> 推送「（见附图）」，不退化为兜底文案
            makeRunUpdatedEvent(task, publicImagesOnlyRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 7) 私下协作失败 -> 不误伤，仍推送失败通知
            makeRunUpdatedEvent(task, privateFailedRun, "failed", {
              occurredAt: now,
              providerInstanceId,
            }),
            // 8) 正常完成 -> 推送真实回复
            makeRunUpdatedEvent(task, publicNormalRun, "completed", {
              occurredAt: now,
              providerInstanceId,
            }),
          ]),
      });

      expect(notices).toHaveLength(5);
      expect(notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "completed",
            threadId: task,
            title: "#236 修复推送门禁",
            body: "最终结论：推送门禁已修复。",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: task,
            title: "#236 修复推送门禁",
            body: "请 Kobe 审计改动。",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: task,
            title: "#236 修复推送门禁",
            body: "（见附图）",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: task,
            subtitle: "Agent 执行失败",
            body: "私下轮次执行异常",
          }),
          expect.objectContaining({
            kind: "completed",
            threadId: task,
            title: "#236 修复推送门禁",
            body: "全部验收完成，可合并。",
          }),
        ]),
      );
    }),
);

it.live("节点心跳无 pong 响应时主动掐断半开连接并在唤醒信号到达时立即跳过退避重连", () =>
  Effect.gen(function* () {
    let connectionCount = 0;
    const firstConnected = Deferred.makeUnsafe<void>();
    const secondConnected = Deferred.makeUnsafe<void>();
    const thirdConnected = Deferred.makeUnsafe<void>();
    let allowPong = false;

    const mockHub = yield* acquireMockNodeHub({
      autoPong: false,
      onSocket: (ws) => {
        connectionCount += 1;
        const current = connectionCount;
        ws.on("ping", (data) => {
          if (allowPong) ws.pong(data);
        });
        if (current === 1) {
          Deferred.doneUnsafe(firstConnected, Effect.void);
        } else if (current === 2) {
          allowPong = true;
          Deferred.doneUnsafe(secondConnected, Effect.void);
          // 模拟网络短暂断开，使节点进入长重连退避等待，再由 wakeTriggers 立刻唤醒重连。
          ws.close(1011, "drop-for-wake-test");
        } else if (current === 3) {
          Deferred.doneUnsafe(thirdConnected, Effect.void);
        }
      },
    });

    const wakePubSub = yield* PubSub.unbounded<DesktopHostWakeEvent>();

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        url: `http://127.0.0.1:${mockHub.port}`,
        token: "mock-hub-token",
        heartbeatIntervalMs: 60,
        pongTimeoutMs: 60,
        wakeCheckIntervalMs: 0,
        reconnectDelay: Duration.seconds(30),
        wakeTriggers: Stream.fromPubSub(wakePubSub),
      });

      yield* Deferred.await(firstConnected);
      // 首次连接不回复 pong：心跳超时后跳过 30s 退避直接重建第 2 条连接。
      yield* Deferred.await(secondConnected);
      // 第 2 条连接被服务端关闭，节点进入 30s 退避；发出 hostWake 立即跳过退避建立第 3 条连接。
      const wakeEvent: DesktopHostWakeEvent = { version: 1, type: "hostWake", reason: "resume" };
      yield* PubSub.publish(wakePubSub, wakeEvent);
      yield* Deferred.await(thirdConnected);

      expect(connectionCount).toBe(3);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(makeMockThreadsLayer(), "bridge-heartbeat-node", "心跳测试 Mac"),
      ),
    );
  }),
);

it.live(
  "重连时补发长时间离线或未收到回执的群任务结果，本机服务重启后跳过已确认的结果，空闲线程续跑仍按需监听",
  () =>
    Effect.gen(function* () {
      const connections: HubNodeFrame[][] = [];
      const replayConfirmed = Deferred.makeUnsafe<void>();
      const mockHub = yield* acquireMockNodeHub({
        onSocket: (ws) => {
          const frames: HubNodeFrame[] = [];
          const current = connections.push(frames);
          let unconfirmed = false;
          let oldConfirmed = false;
          ws.on("message", (data) => {
            const frame = JSON.parse(String(data)) as HubNodeFrame;
            frames.push(frame);
            if (frame.type === "node.register") {
              ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            } else if (frame.type === "msg.commit" && frame.requestAck) {
              if (current === 1 && frame.roomId === "room-recent") {
                unconfirmed = true;
              } else {
                ws.send(
                  JSON.stringify({
                    type: "msg.ack",
                    clientMsgId: frame.clientMsgId,
                    roomId: frame.roomId,
                    agentId: frame.agentId,
                  }),
                );
              }
            } else if (frame.type === "stream.delta" && frame.done) {
              if (current === 1 && frame.roomId === "room-old") oldConfirmed = true;
              if (current === 2 && frame.roomId === "room-recent") {
                Deferred.doneUnsafe(replayConfirmed, Effect.void);
              }
            }
            if (current === 1 && unconfirmed && oldConfirmed && ws.readyState === ws.OPEN) {
              ws.close(1011, "drop-after-replay");
            }
          });
        },
      });

      const now = yield* DateTime.now;
      const providerInstanceId = ProviderInstanceId.make("codex");
      const recentThread = ThreadId.make("club-hub:room-recent:agent");
      const activeThread = ThreadId.make("club-hub:room-active:agent");
      const oldThread = ThreadId.make("club-hub:room-old:agent");
      const idleThread = ThreadId.make("club-hub:room-idle:agent");
      const recentRun = RunId.make("run:recent");
      const oldRun = RunId.make("run:old");
      const run = (
        threadId: ThreadId,
        id: RunId,
        status: "completed" | "running",
        userMessageId: string,
        at = now,
      ) =>
        makeRunPayload(threadId, id, status, {
          providerInstanceId,
          userMessageId,
          rootNodeId: NodeId.make(`node:${id}`),
          at,
        });
      const oldCompletion = DateTime.subtract(now, { days: 3 });
      const records = new Map([
        [recentThread, [run(recentThread, recentRun, "completed", "user:recent")]],
        [oldThread, [run(oldThread, oldRun, "completed", "user:old", oldCompletion)]],
        [
          activeThread,
          [run(activeThread, RunId.make("run:active"), "running", "club-hub:dispatch")],
        ],
      ]);
      const shellOf = (threadId: ThreadId) => {
        const base = {
          ...liveThreadShell(threadId, { activeRunId: null }),
          club: { kind: "task" as const, agentId: "agent" },
        };
        if (threadId === activeThread)
          return {
            ...base,
            activeRunId: RunId.make("run:active"),
            latestRunId: RunId.make("run:active"),
          };
        if (threadId === recentThread)
          return {
            ...base,
            status: "completed" as const,
            latestRunId: recentRun,
            latestRunCompletedAt: now,
          };
        if (threadId === idleThread) return base;
        return {
          ...base,
          status: "completed" as const,
          latestRunId: oldRun,
          latestRunCompletedAt: oldCompletion,
        };
      };
      const watched: ThreadId[] = [];
      const restarted = Deferred.makeUnsafe<void>();
      const idleWatched = Deferred.makeUnsafe<void>();
      const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.fromPubSub(events),
        getShellSnapshot: () =>
          Effect.succeed({
            ...emptyShellSnapshot,
            threads: [recentThread, oldThread, idleThread, activeThread].map(shellOf),
          } as never),
        getThreadShell: (threadId) => Effect.succeed(shellOf(threadId) as never),
        getThreadEventSequence: (threadId) =>
          Effect.sync(() => {
            watched.push(threadId);
            if (watched.filter((id) => id === activeThread).length === 3)
              Deferred.doneUnsafe(restarted, Effect.void);
            if (threadId === idleThread) Deferred.doneUnsafe(idleWatched, Effect.void);
            return 0;
          }),
        getThreadRecords: (threadId, tables, filters) => {
          if ((tables as ReadonlyArray<string>).includes("runs"))
            return Effect.succeed({ runs: records.get(threadId) ?? [] } as never);
          if ((tables as ReadonlyArray<string>).includes("messages"))
            return Effect.succeed({
              messages: (filters?.messageIds ?? []).map((id) => ({
                id,
                role: "user",
                createdBy: "user",
              })),
            } as never);
          return Effect.succeed({
            turnItems: [
              {
                type: "assistant_message",
                phase: "final_answer",
                text: "已完成",
                streaming: false,
                status: "completed",
                ordinal: 1,
              },
            ],
          } as never);
        },
        streamStoredEventsFrom: () => Stream.never,
        clubHubTaskFinish: () => Effect.undefined,
        clearClubHubTaskFinish: () => Effect.void,
      });
      const settingsLayer = makeAgentSettingsLayer("agent", "验收 Agent");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const completed of [records.get(recentThread)![0]!, records.get(oldThread)![0]!]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (thread_id, run_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (
              ${completed.threadId}, ${completed.id}, 1, 'codex', 'completed',
              ${DateTime.formatIso(completed.requestedAt)},
              ${DateTime.formatIso(completed.completedAt!)}, ${JSON.stringify(completed)}
            )
          `;
        }
        const options = mockBridgeOptions(mockHub.port);
        const bridge = yield* ClubHubBridge.start(options);
        yield* Deferred.await(replayConfirmed);
        const first = connections[0]!.filter((frame) => frame.type === "msg.commit");
        expect(first.map(({ roomId }) => roomId).sort()).toEqual(["room-old", "room-recent"]);
        expect(connections[1]!.filter((frame) => frame.type === "msg.commit")).toEqual([
          first.find(({ roomId }) => roomId === "room-recent"),
        ]);
        const receipts = yield* sql`SELECT run_id FROM club_hub_reply_receipts ORDER BY run_id`;
        expect(receipts).toEqual([{ run_id: oldRun }, { run_id: recentRun }]);
        yield* Fiber.interrupt(bridge);
        const restartedBridge = yield* ClubHubBridge.start(options);
        yield* Deferred.await(restarted);
        expect(connections[2]!.filter((frame) => frame.type === "msg.commit")).toEqual([]);
        expect(watched.filter((id) => id === recentThread)).toHaveLength(2);
        expect(watched.filter((id) => id === oldThread)).toHaveLength(1);

        yield* PubSub.publish(events, {
          type: "run.created",
          id: EventId.make("event:idle-continuation"),
          threadId: idleThread,
          runId: RunId.make("run:idle-continuation"),
          providerInstanceId,
          occurredAt: now,
          payload: run(idleThread, RunId.make("run:idle-continuation"), "running", "user:wake"),
        } as never);
        yield* Deferred.await(idleWatched);
        expect(watched.filter((id) => id === idleThread)).toHaveLength(1);
        yield* Fiber.interrupt(restartedBridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(threadsLayer, "bridge-lazy-watch-node", "按需监听测试 Mac", settingsLayer),
        ),
      );
    }),
);

it.live(
  "ClubHubBridge.layer 一并上报 DirectEndpoints 的私网局域网/Tailnet 地址与中继地址，配对链接保持中继兜底",
  () =>
    Effect.gen(function* () {
      const { origin, query, session } = yield* acquireTestHub();
      const user = yield* Effect.promise(() => session("direct-endpoints-owner"));
      const environmentId = EnvironmentId.make("direct-endpoints-node");
      const services = Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSettings.layerTest({}).pipe(Layer.orDie),
        makeEnvLayer(environmentId, "局域网直连 Mac"),
        makeMockThreadsLayer(),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () =>
            Effect.succeed([
              { kind: "lan", httpBaseUrl: "http://192.168.1.50:16758/" },
              { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:16758/" },
            ]),
          resolve: () => Effect.succeed([]),
        }),
        makePairingAuthLayer("direct-link", "pairing-direct", "direct-endpoints-owner"),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { CLUB_HUB_URL: origin, CLUB_HUB_TOKEN: user.token } }),
        ),
      );
      yield* Layer.build(ClubHubBridge.layer.pipe(Layer.provide(services)));
      const relay = `${origin}/api/hub/relay/${environmentId}/`;
      yield* Effect.promise(async () => {
        await expect
          .poll(() => query(`SELECT pairing_url FROM hub_nodes WHERE id = '${environmentId}'`), {
            timeout: 5000,
          })
          .toBe(relay + "pair#token=pairing-direct");
        expect(
          JSON.parse(
            await query(`SELECT endpoints_json FROM hub_nodes WHERE id = '${environmentId}'`),
          ),
        ).toEqual(["http://192.168.1.50:16758/", "http://100.101.102.103:16758/", relay]);
      });
    }),
);

it.live("ClubHubBridge.layer 支持通过 CLUB_HUB_TOKEN_FILE 读取无界面机器凭据并自动注册上线", () =>
  Effect.gen(function* () {
    const { origin, query, session } = yield* acquireTestHub();
    const user = yield* Effect.promise(() => session("headless-token-file-owner"));
    const environmentId = EnvironmentId.make("headless-token-file-node");
    const tokenFile = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-hub-token-file-"));
        const file = NodePath.join(dir, "hub-token");
        NodeFS.writeFileSync(file, `${user.token}\n`, { mode: 0o600 });
        return { dir, file };
      }),
      ({ dir }) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const services = Layer.mergeAll(
      NodeServices.layer,
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest({}).pipe(Layer.orDie),
      makeEnvLayer(environmentId, "Linux 无界面主机"),
      makeMockThreadsLayer(),
      makePairingAuthLayer("headless-link", "pairing-headless", "headless-token-file-owner"),
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { CLUB_HUB_URL: origin, CLUB_HUB_TOKEN_FILE: tokenFile.file },
        }),
      ),
    );
    yield* Layer.build(ClubHubBridge.layer.pipe(Layer.provide(services)));
    const relay = `${origin}/api/hub/relay/${environmentId}/`;
    yield* Effect.promise(async () => {
      await expect
        .poll(() => query(`SELECT pairing_url FROM hub_nodes WHERE id = '${environmentId}'`), {
          timeout: 5000,
        })
        .toBe(relay + "pair#token=pairing-headless");
    });
  }),
);

it.live("节点握手遭遇静默 TCP 对端挂起时，取消任务会立即中断并关闭连接", () =>
  Effect.gen(function* () {
    const peerConnected = Deferred.makeUnsafe<void>();
    const peerClosed = Deferred.makeUnsafe<void>();
    const hangingServer = yield* acquireMockNodeHub({
      onConnection: (socket) => {
        Deferred.doneUnsafe(peerConnected, Effect.void);
        socket.once("close", () => Deferred.doneUnsafe(peerClosed, Effect.void));
      },
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        url: `http://127.0.0.1:${hangingServer.port}`,
        token: "mock-hub-token",
        wakeCheckIntervalMs: 0,
      });
      yield* Deferred.await(peerConnected);
      // 对端永不返回 HTTP 101，中断 bridge 必须立刻退出并断开 TCP。
      yield* Fiber.interrupt(bridge);
      yield* Deferred.await(peerClosed);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(makeMockThreadsLayer(), "hanging-handshake-node", "握手测试 Mac"),
      ),
    );
  }),
);

it.live(
  "Hub 任务区分主责与协作者本地线程形态，双向同步外部消息与 Owner 本地追问并隐藏过程增量",
  () =>
    Effect.gen(function* () {
      const { origin, port, query, registerNode, session } = yield* acquireTestHub();
      const alice = yield* Effect.promise(() => session("task-unify-alice", "Alice Owner"));
      const bob = yield* Effect.promise(() => session("task-unify-bob", "Bob Owner"));
      const aliceHttp = hubClient(origin, alice.token);
      const bobHttp = hubClient(origin, bob.token);

      const parent = yield* createHubRoom(aliceHttp, {
        kind: "group",
        name: "跨人项目群",
        visibility: "private",
      });
      yield* addHubRoomMember(aliceHttp, parent.id, "user", bob.user.id);

      const bobNode = yield* Effect.promise(() =>
        registerNode(bob, {
          nodeId: "bob-node",
          name: "Bob Mac",
          relayCapabilities: { binary: true },
          waitFor: "registered",
          agents: [
            {
              id: "bob-agent",
              name: "Bob Agent",
              description: "协作者",
              avatarUrl: "https://example.com/bob.png",
              mentionable: true,
            },
          ],
        }),
      );
      const bobClient = yield* Effect.promise(() => openSocket(port, bob.token));
      const aliceClient = yield* Effect.promise(() => openSocket(port, alice.token));
      yield* Effect.promise(() => aliceClient.sync());
      yield* Effect.promise(() => bobClient.sync());
      yield* addHubRoomMember(bobHttp, parent.id, "agent", "bob-agent");

      const projectId = ProjectId.make("task-unify-project");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("acpRegistry"),
        model: "grok-build",
      };
      const folders = makeMockFolders(projectId);
      const settingsLayer = makeAgentSettingsLayer("alice-agent", "Alice Agent", {
        description: "主责 Agent",
        modelSelection,
        defaultProjectId: projectId,
        responseStreamingMode: "paragraph",
        providerInstances: {
          [modelSelection.instanceId]: { driver: "acpRegistry", enabled: true },
        },
      });

      const harness = AcpRegistryOrchestratorReplayHarness;
      const simpleRecording = yield* readReplayFixtureTranscript(
        new URL(
          "../orchestration-v2/testkit/fixtures/simple/registry_transcript.ndjson",
          import.meta.url,
        ),
      );
      const multiTurnRecording = yield* readReplayFixtureTranscript(
        new URL(
          "../orchestration-v2/testkit/fixtures/multi_turn/registry_transcript.ndjson",
          import.meta.url,
        ),
      );
      const rewriteSessionId = (value: unknown, sessionId: string): unknown => {
        if (typeof value === "string") return value.replaceAll("grok-replay-session-1", sessionId);
        if (Array.isArray(value)) return value.map((item) => rewriteSessionId(item, sessionId));
        if (typeof value === "object" && value !== null) {
          return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, rewriteSessionId(item, sessionId)]),
          );
        }
        return value;
      };
      const retargetEntries = (
        entries: typeof simpleRecording.entries,
        sessionId: string,
      ): typeof simpleRecording.entries =>
        entries.map((entry) => {
          const rewritten = rewriteSessionId(entry, sessionId) as (typeof entries)[number];
          return rewritten.type === "expect_outbound" &&
            typeof rewritten.frame === "object" &&
            rewritten.frame !== null &&
            "method" in rewritten.frame &&
            rewritten.frame.method === "session/prompt"
            ? {
                ...rewritten,
                frame: {
                  kind: "request",
                  method: "session/prompt",
                  params: { sessionId, prompt: "<any>" },
                },
              }
            : rewritten;
        });
      const registryLayer = harness
        .makeProviderAdapterRegistryLayer(
          yield* harness.decodeTranscript({
            ...simpleRecording,
            scenario: "club-hub-unify",
            entries: [
              ...retargetEntries(simpleRecording.entries, "grok-replay-collab-1"),
              ...retargetEntries(multiTurnRecording.entries, "grok-replay-primary-1"),
            ],
          }),
        )
        .pipe(Layer.orDie);
      const { databaseLayer, threadsLayer } = yield* makeReplayBridgeRuntime({
        name: "club-hub-unify",
        registryLayer,
        settingsLayer,
        folders,
      });
      const environmentId = EnvironmentId.make("alice-node");

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;

        yield* seedHubNodeAndAgent(
          query,
          environmentId,
          alice.user.id,
          "Alice Mac",
          "alice-agent",
          "Alice Agent",
        );
        yield* addHubRoomMember(aliceHttp, parent.id, "agent", "alice-agent");

        // 场景 1：Bob 主责的任务里 Alice Agent 仅作协作者。
        const collabTask = yield* createHubRoom(bobHttp, {
          kind: "task",
          name: "Bob 主责任务",
          parentRoomId: parent.id,
          assigneeAgentId: "bob-agent",
          requestId: "unify-collab-room",
        });
        // 只有任务双方能在任务内发言：让 Alice 作为发起方（代 Alice 建任务的结果）。
        yield* Effect.promise(() =>
          query(
            `UPDATE hub_rooms SET owner_user_id = '${alice.user.id}' WHERE id = '${collabTask.id}'`,
          ),
        );
        aliceClient.send({
          type: "msg.send",
          roomId: collabTask.id,
          clientMsgId: "alice-mention-own-collab",
          msgType: "text",
          body: { text: "@Alice Agent 帮忙补充数据" },
          mentions: [{ actorKind: "agent", actorId: "alice-agent" }],
        });
        yield* Effect.promise(() => aliceClient.next("msg.ack"));

        const streamTextDeltas: Array<{ roomId: string; delta: string; status?: string }> = [];
        const alicePresence = (status: "online" | "offline") =>
          Effect.promise(() =>
            aliceClient.next(
              "presence.update",
              (frame) => frame.actorId === "alice-agent" && frame.status === status,
            ),
          );
        const bridge = yield* ClubHubBridge.start({ url: origin, token: alice.token });
        yield* alicePresence("online");

        const waitTaskCommit = (roomId: string) =>
          Effect.gen(function* () {
            const firstStream = yield* Effect.promise(() =>
              aliceClient.next(
                "stream.delta",
                ({ roomId: id, done }) => id === roomId && done !== true,
              ),
            );
            const { message } = yield* Effect.promise(() =>
              aliceClient.next(
                "msg.new",
                ({ message }) => message.roomId === roomId && message.senderKind === "agent",
              ),
            );
            const extras: Array<
              Extract<(typeof aliceClient.frames)[number], { type: "stream.delta" }>
            > = [];
            for (let index = aliceClient.frames.length - 1; index >= 0; index--) {
              const frame = aliceClient.frames[index]!;
              if (frame.type === "stream.delta" && frame.roomId === roomId) {
                extras.unshift(frame);
                aliceClient.frames.splice(index, 1);
              }
            }
            for (const frame of [firstStream, ...extras]) {
              streamTextDeltas.push({
                roomId: frame.roomId,
                delta: frame.delta,
                ...(frame.status !== undefined ? { status: frame.status } : {}),
              });
            }
            return message;
          });

        const collabReply = yield* waitTaskCommit(collabTask.id);
        expect(collabReply.body).toEqual({ text: "fixture simple ok" });
        const collabProj = yield* threads.getThreadProjection(
          ThreadId.make(`club-hub:${collabTask.id}:alice-agent`),
        );
        expect(collabProj.thread.club).toEqual({
          kind: "room",
          agentId: "alice-agent",
          hubRoomId: collabTask.id,
        });

        // 场景 2：Alice 主责的任务。
        const primaryTask = yield* createHubRoom(aliceHttp, {
          kind: "task",
          name: "Alice 主责任务",
          parentRoomId: parent.id,
          assigneeAgentId: "alice-agent",
          body: "请作为主责先出初版",
          requestId: "unify-primary-room",
        });

        const primaryReply = yield* waitTaskCommit(primaryTask.id);
        expect(primaryReply.body).toEqual({ text: "first fixture turn complete" });
        const primaryThreadId = ThreadId.make(`club-hub:${primaryTask.id}:alice-agent`);
        const primaryProj = yield* threads.getThreadProjection(primaryThreadId);
        expect(primaryProj.thread.club).toEqual({
          kind: "task",
          agentId: "alice-agent",
          hubRoomId: primaryTask.id,
        });

        // 发起方 Bob（Alice Agent 代其建任务）在主责任务里 @自己的协作者 bob-agent，并由 bob-agent 提交最终结果。
        yield* Effect.promise(() =>
          query(
            `UPDATE hub_rooms SET owner_user_id = '${bob.user.id}' WHERE id = '${primaryTask.id}'`,
          ),
        );
        bobClient.send({
          type: "msg.send",
          roomId: primaryTask.id,
          clientMsgId: "bob-ask-external",
          msgType: "text",
          body: { text: "@Bob Agent 请核查日志" },
          mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
        });
        yield* Effect.promise(() => bobClient.next("msg.ack"));
        const bobDispatch = yield* Effect.promise(async () => {
          for (;;) {
            const frame = await bobNode.next();
            if (frame.type === "input.dispatch" && frame.message.roomId === primaryTask.id) {
              return frame;
            }
          }
        });
        expect(bobDispatch).toMatchObject({
          roomKind: "task",
          assigneeAgentId: "alice-agent",
          agentId: "bob-agent",
        });
        bobNode.send({
          type: "msg.commit",
          dispatchId: bobDispatch.dispatchId,
          roomId: primaryTask.id,
          agentId: "bob-agent",
          runId: "bob-collab-run-1",
          clientMsgId: "bob-collab-commit-1",
          msgType: "text",
          body: { text: "Bob 外部协作者最终结论" },
          replyToSeq: bobDispatch.message.seq,
        });
        yield* Effect.promise(() =>
          aliceClient.next(
            "msg.new",
            ({ message }) =>
              message.roomId === primaryTask.id &&
              message.senderKind === "agent" &&
              message.senderId === "bob-agent",
          ),
        );

        // 等待本地主责线程同步收到外部追问（user）与外部协作者最终回复（assistant external）。
        const hasSyncedExternal = (
          proj: Effect.Success<ReturnType<typeof threads.getThreadProjection>>,
        ) =>
          proj.turnItems.some((item) => item.id === `club-hub-msg:${primaryTask.id}:3`) &&
          proj.turnItems.some((item) => item.id === `club-hub-msg:${primaryTask.id}:4`);
        const syncedAfterSeq = yield* threads.getThreadEventSequence(primaryThreadId);
        let syncedProj = yield* threads.getThreadProjection(primaryThreadId);
        if (!hasSyncedExternal(syncedProj)) {
          yield* threads
            .streamStoredEventsFrom({
              threadId: primaryThreadId,
              afterSequence: syncedAfterSeq,
            })
            .pipe(
              Stream.filter(({ event }) => event.type === "turn-item.updated"),
              Stream.filterEffect(() =>
                threads.getThreadProjection(primaryThreadId).pipe(Effect.map(hasSyncedExternal)),
              ),
              Stream.runHead,
            );
          syncedProj = yield* threads.getThreadProjection(primaryThreadId);
        }
        expect(
          syncedProj.turnItems.find((item) => item.id === `club-hub-msg:${primaryTask.id}:3`),
        ).toMatchObject({
          type: "user_message",
          text: "Bob Owner：@Bob Agent 请核查日志",
        });
        expect(
          syncedProj.turnItems.find((item) => item.id === `club-hub-msg:${primaryTask.id}:4`),
        ).toMatchObject({
          type: "assistant_message",
          text: "Bob 外部协作者最终结论",
          clubSource: expect.objectContaining({
            agentId: "bob-agent",
            authorName: "Bob Agent",
            external: true,
          }),
        });

        // 断开重连验证：启动扫描重连监控 open 主责任务，同时 Hub 回放外部消息保持幂等去重。
        yield* Fiber.interrupt(bridge);
        yield* alicePresence("offline");
        const bridge2 = yield* ClubHubBridge.start({ url: origin, token: alice.token });
        yield* alicePresence("online");

        // Owner 在 open 主责线程 primaryThreadId 本地追问，结果同步到 Hub 并隐藏中间增量。
        yield* threads.sendToThread({
          commandId: CommandId.make("owner-local-followup-1"),
          messageId: MessageId.make("owner-local-followup-msg-1"),
          threadId: primaryThreadId,
          projectId,
          text: "本地补充追问",
          modelSelection,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        const localFollowUpCommit = yield* waitTaskCommit(primaryTask.id);
        expect(localFollowUpCommit).toMatchObject({
          senderKind: "agent",
          senderId: "alice-agent",
          body: { text: "second fixture turn complete" },
        });
        expect(localFollowUpCommit.clientMsgId).toMatch(/^cont_/);

        // 任务房间流式增量只传状态，不透传中间文本碎片。
        expect(streamTextDeltas.length).toBeGreaterThan(0);
        for (const frame of streamTextDeltas) {
          expect(frame.delta).toBe("");
        }

        yield* Fiber.interrupt(bridge2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            threadsLayer,
            settingsLayer,
            makeEnvLayer(environmentId, "Alice Mac"),
            folders,
            databaseLayer,
          ),
        ),
      );
    }),
);

it.live(
  "群聊和任务房间附件经节点下载认领后送达 Agent 线程，保留历史附件名称，下载失败降级为文本提示",
  () =>
    Effect.gen(function* () {
      const { origin, query, session } = yield* acquireTestHub();
      const user = yield* Effect.promise(() => session("bridge-attach-owner"));
      const http = hubClient(origin, user.token);
      const environmentId = EnvironmentId.make("bridge-attach-node");
      const projectId = ProjectId.make("bridge-attach-project");
      const modelSelection = CLAUDE_MODEL_SELECTION;

      yield* seedHubNodeAndAgent(
        query,
        environmentId,
        user.user.id,
        "附件节点",
        "attach-agent",
        "附件 Agent",
      );

      const group = yield* createHubRoom(http, {
        kind: "group",
        name: "附件联调群",
        visibility: "private",
        members: [{ actorKind: "agent", actorId: "attach-agent" }],
      });

      const sendAttachment = (
        roomId: string,
        payload: {
          readonly clientMsgId: string;
          readonly text: string;
          readonly mentions?: ReadonlyArray<{ actorKind: "agent"; actorId: string }>;
          readonly files: ReadonlyArray<{
            readonly name: string;
            readonly mimeType: string;
            readonly bytes: Uint8Array;
          }>;
        },
      ) => {
        const form = new FormData();
        form.set(
          "message",
          JSON.stringify({
            clientMsgId: payload.clientMsgId,
            text: payload.text,
            ...(payload.mentions ? { mentions: payload.mentions } : {}),
            files: payload.files.map(({ name, mimeType }) => ({ name, mimeType })),
          }),
        );
        for (const file of payload.files) {
          form.append(
            "file",
            new File([Buffer.from(file.bytes)], file.name, { type: file.mimeType }),
          );
        }
        return fetch(`${origin}/api/hub/rooms/${roomId}/attachment-messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${user.token}` },
          body: form,
        }).then((response) => expectJson(response, HubSendMessageResult));
      };

      // 先在群里留一条历史附件消息（不 @ Agent），随后再 @ Agent 并带图片与 PDF。
      const historyBytes = Uint8Array.from([1, 2, 3, 4]);
      yield* Effect.promise(() =>
        sendAttachment(group.id, {
          clientMsgId: "hist-attach-msg",
          text: "背景资料",
          files: [{ name: "context.txt", mimeType: "text/plain", bytes: historyBytes }],
        }),
      );

      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 10, 20]);
      const pdfBytes = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 30, 40]);

      const settingsLayer = makeAgentSettingsLayer("attach-agent", "附件 Agent", {
        description: "处理附件",
        modelSelection,
        defaultProjectId: projectId,
        providerInstances: {
          [modelSelection.instanceId]: { driver: "claudeAgent", enabled: true },
        },
      });
      const folders = makeMockFolders(projectId);
      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "club-bridge-attachments-",
      }).pipe(Layer.provideMerge(NodeServices.layer));
      const documentsLayer = Layer.mock(DocumentText.DocumentText)({
        ensure: () => Effect.undefined,
      });

      const shells = new Map<ThreadId, ReturnType<typeof liveThreadShell>>();
      const sentInputs: Array<ThreadManagement.ThreadManagementSendInput> = [];
      const delivered = yield* Queue.unbounded<void>();
      const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

      const threadsLayer = makeMockThreadsLayer({
        streamStoredEventsFrom: () => Stream.empty,
        getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: (_threadId, fields, filter) =>
          Effect.gen(function* () {
            if (
              (fields as ReadonlyArray<string>).includes("turnItems") &&
              filter?.turnItemTypes?.includes("assistant_message")
            ) {
              yield* Queue.offer(delivered, undefined);
            }
            return { turnItems: [], runs: [], messages: [] } as never;
          }),
        markClubHubOwnerInput: () => Effect.void,
        dispatch: makeInMemoryThreadDispatch(shells),
        sendToThread: (input) =>
          Effect.sync(() => {
            sentInputs.push(input);
            return {
              dispatch: { storedEvents: [] } as never,
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: null,
                nodeId: null,
                role: "user",
                createdBy: "user",
                creationSource: "server",
                text: input.text,
                attachments: input.attachments,
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
              run: makeRunPayload(input.threadId, `run-${sentInputs.length}`, "completed", {
                ordinal: sentInputs.length,
                modelSelection,
                userMessageId: input.messageId,
                at: now,
              }),
              turnItem: null,
              delivery: "queued",
            } satisfies ThreadManagement.ThreadManagementSendResult;
          }),
      });
      const baseLayer = Layer.mergeAll(
        threadsLayer,
        settingsLayer,
        makeEnvLayer(environmentId, "附件测试机"),
        folders,
        configLayer,
        documentsLayer,
        SqlitePersistence.layerMemory,
      );

      // 1) 成功场景：群聊与任务房均下载并认领为线程正式附件（非 pending-），清理暂存文件。
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const bridge = yield* ClubHubBridge.start({ url: origin, token: user.token });

        yield* Effect.promise(() =>
          sendAttachment(group.id, {
            clientMsgId: "group-attach-msg",
            text: "@附件 Agent 看图和文档",
            mentions: [{ actorKind: "agent", actorId: "attach-agent" }],
            files: [
              { name: "preview.png", mimeType: "image/png", bytes: pngBytes },
              { name: "spec.pdf", mimeType: "application/pdf", bytes: pdfBytes },
            ],
          }),
        );
        yield* Queue.take(delivered);

        const groupSend = sentInputs.at(-1)!;
        expect(groupSend.text).toContain("背景资料\n[附件] context.txt");
        expect(groupSend.text).toContain("@附件 Agent 看图和文档\n[附件] preview.png、spec.pdf");
        expect(groupSend.attachments).toHaveLength(2);
        expect(groupSend.attachments[0]).toMatchObject({
          type: "image",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
        });
        expect(groupSend.attachments[1]).toMatchObject({
          type: "file",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: pdfBytes.byteLength,
        });
        for (const [index, expected] of [pngBytes, pdfBytes].entries()) {
          const attachment = groupSend.attachments[index]!;
          expect(attachment.id.startsWith("pending-")).toBe(false);
          const storedPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment,
          })!;
          expect(NodeFS.existsSync(storedPath)).toBe(true);
          expect(new Uint8Array(NodeFS.readFileSync(storedPath))).toEqual(expected);
        }
        const entries = NodeFS.readdirSync(config.attachmentsDir);
        expect(entries.some((name) => name.startsWith("pending-"))).toBe(false);

        // 任务房发送附件
        const task = yield* createHubRoom(http, {
          kind: "task",
          parentRoomId: group.id,
          name: "任务传附件",
          assigneeAgentId: "attach-agent",
          body: "先看下要求",
          requestId: "bridge-task-attach-room",
        });
        yield* Queue.take(delivered);

        yield* Effect.promise(() =>
          sendAttachment(task.id, {
            clientMsgId: "task-attach-msg",
            text: "补充截图",
            files: [{ name: "task.png", mimeType: "image/png", bytes: pngBytes }],
          }),
        );
        yield* Queue.take(delivered);

        const taskSend = sentInputs.at(-1)!;
        expect(taskSend.text).toContain("补充截图\n[附件] task.png");
        expect(taskSend.attachments).toHaveLength(1);
        expect(taskSend.attachments[0]!.id.startsWith("pending-")).toBe(false);
        const taskStoredPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: taskSend.attachments[0]!,
        })!;
        expect(new Uint8Array(NodeFS.readFileSync(taskStoredPath))).toEqual(pngBytes);

        yield* Fiber.interrupt(bridge);
      }).pipe(Effect.provide(baseLayer));

      // 2) 失败降级场景：附件下载 HTTP 失败时，仍把文本消息与失败提示送达 Agent，不阻断派发。
      yield* Effect.promise(() => query("UPDATE hub_node_dispatches SET status = 'done'"));
      const failingHttpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("unavailable", { status: 500 })),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start({ url: origin, token: user.token });
        yield* Effect.promise(() =>
          sendAttachment(group.id, {
            clientMsgId: "group-attach-fail-msg",
            text: "@附件 Agent 降级验证",
            mentions: [{ actorKind: "agent", actorId: "attach-agent" }],
            files: [{ name: "broken.png", mimeType: "image/png", bytes: pngBytes }],
          }),
        );
        yield* Queue.take(delivered);

        const degraded = sentInputs.at(-1)!;
        expect(degraded.attachments).toEqual([]);
        expect(degraded.text).toContain("@附件 Agent 降级验证\n[附件] broken.png");
        expect(degraded.text).toContain("（附件 broken.png 读取失败）");

        yield* Fiber.interrupt(bridge);
      }).pipe(Effect.provide(Layer.merge(baseLayer, failingHttpLayer)));
    }),
);

it.live("外派私聊派发不进常规会话：节点声明外派能力，沙箱单轮结果带结束信号直接提交", () =>
  Effect.gen(function* () {
    const frames: HubNodeFrame[] = [];
    const committed = Deferred.makeUnsafe<HubNodeFrame>();
    const mockHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        frames.push(frame);
        if (frame.type === "node.register") {
          ws.send(JSON.stringify({ type: "node.registered" }));
          ws.send(
            JSON.stringify(
              makeInputDispatchFrame({
                dispatchId: "dispatch-outreach-1",
                agentId: "agent",
                roomName: null,
                roomKind: "dm_agent",
                message: makeHubMessage(2, "user", "u-target", "周五三点可以", {
                  roomId: "room-outreach",
                  createdAt: "2026-12-04T10:01:00.000Z",
                }),
                outreach: {
                  id: "outreach-1",
                  phase: "reply",
                  goal: "约周五评审",
                  ownerUserId: "u-owner",
                  ownerName: "Owner",
                  targetUserId: "u-target",
                  targetName: "同事",
                  maxTurns: 8,
                  usedTurns: 1,
                  expiresAt: "2026-12-05T10:00:00.000Z",
                  startSeq: 1,
                },
              }),
            ),
          );
        } else if (frame.type === "msg.commit" || frame.type === "dispatch.failed") {
          Deferred.doneUnsafe(committed, Effect.succeed(frame));
        }
      },
    });
    const turns: Array<{ readonly outreachId: string; readonly texts: ReadonlyArray<unknown> }> =
      [];
    const noted: Array<{ readonly outreachId: string; readonly mayHaveEnded: boolean }> = [];
    const outreachLayer = Layer.mock(ClubOutreach.ClubOutreach)({
      capableRuntimes: Effect.succeed(["codex"]),
      capabilityChanges: Stream.never,
      bindHub: () => {},
      clearHub: () => {},
      runTurn: ({ outreach, messages }) =>
        Effect.sync(() => {
          turns.push({ outreachId: outreach.id, texts: messages.map((item) => item.body) });
          return {
            reply: "太好了，那就周五三点见。",
            end: { reason: "goal" as const, summary: "对方确认周五三点可以" },
          };
        }),
      noteTurnCommitted: (input) =>
        Effect.sync(() => {
          noted.push({ outreachId: input.outreachId, mayHaveEnded: input.mayHaveEnded });
        }),
    });
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getThreadShell: () => Effect.succeed(null),
      streamStoredEventsFrom: () => Stream.never,
    });
    const settingsLayer = makeAgentSettingsLayer("agent", "外派 Agent");

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(mockHub.port));
      const commit = yield* Deferred.await(committed);
      expect(frames.find((frame) => frame.type === "node.register")).toMatchObject({
        outreachCapability: { runtimes: ["codex"] },
      });
      expect(commit).toMatchObject({
        type: "msg.commit",
        roomId: "room-outreach",
        agentId: "agent",
        dispatchId: "dispatch-outreach-1",
        clientMsgId: "dispatch-outreach-1",
        msgType: "text",
        body: { text: "太好了，那就周五三点见。" },
        outreachEnd: { reason: "goal", summary: "对方确认周五三点可以" },
      });
      expect(turns).toEqual([{ outreachId: "outreach-1", texts: [{ text: "周五三点可以" }] }]);
      expect(noted).toEqual([{ outreachId: "outreach-1", mayHaveEnded: true }]);
      expect(frames.some((frame) => frame.type === "stream.delta")).toBe(false);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        Layer.merge(
          makeBridgeDeps(threadsLayer, "bridge-outreach-node", "外派测试 Mac", settingsLayer),
          outreachLayer,
        ),
      ),
    );
  }),
);

it.live("ClubHubBridge 请求遇到契约解码失败时保留告警日志与路径，同时对上层返回友好提示", () =>
  Effect.gen(function* () {
    const mockHub = yield* acquireMockNodeHub({
      onHttp: (request, response) => {
        if (request.url === "/api/hub/outreaches" && request.method === "POST") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ id: "bare-outreach-without-wrapper" }));
          return;
        }
        response.writeHead(404).end();
      },
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") ws.send(JSON.stringify({ type: "node.registered" }));
      },
    });

    const boundHub = Deferred.makeUnsafe<ClubOutreach.ClubOutreachHub>();
    const warnings: Array<Logger.Options<unknown>> = [];
    const outreachLayer = Layer.mock(ClubOutreach.ClubOutreach)({
      capableRuntimes: Effect.succeed([]),
      capabilityChanges: Stream.never,
      bindHub: (hub) => {
        Deferred.doneUnsafe(boundHub, Effect.succeed(hub));
      },
      clearHub: () => {},
    });
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getThreadShell: () => Effect.succeed(null),
      streamStoredEventsFrom: () => Stream.never,
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(mockHub.port));
      const hub = yield* Deferred.await(boundHub);
      const failure = yield* Effect.flip(
        hub.request("POST", "api/hub/outreaches", HubOutreachResult, {}),
      );
      expect(failure).toMatchObject({
        code: "unavailable",
        message: "暂时无法连接消息服务",
      });
      const formatted = warnings
        .filter((entry) => entry.logLevel === "Warn")
        .map((entry) => Logger.formatLogFmt.log(entry))
        .join("\n");
      expect(formatted).toContain("api/hub/outreaches");
      expect(formatted).toContain("POST");
      expect(formatted).toContain("outreach");
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeBridgeDeps(
            threadsLayer,
            "bridge-decode-log-node",
            "解码日志测试 Mac",
            ServerSettings.layerTest({ clubAgents: {} }).pipe(Layer.orDie),
          ),
          outreachLayer,
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      ),
    );
  }),
);

it.live("群回复自动上传工作区内合规非图片交付文件，拒绝越界、隐藏路径与敏感文件名", () =>
  Effect.gen(function* () {
    const workspaceDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "club-bridge-deliv-ws-"),
    );
    const outsideDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-bridge-deliv-out-"));
    const pdfBytes = Buffer.from("%PDF-1.4\n%deliverable\n");
    const xlsxBytes = Buffer.from("PK\x03\x04xlsx-content");
    const ws = (...parts: ReadonlyArray<string>) => NodePath.join(workspaceDir, ...parts);
    const files = {
      validPdf: ws("Q4方案.pdf"),
      validXlsx: ws("台账.xlsx"),
      secretPdf: ws("api_secret.pdf"),
      serviceAccountJson: ws("service-account.json"),
      leakedKeyMd: ws("notes.md"),
      jsonSymlinkPdf: ws("fake.pdf"),
      nestedSecretPdf: ws("secrets", "report.pdf"),
      hiddenPdf: ws(".hidden", "internal.pdf"),
      outsidePdf: NodePath.join(outsideDir, "outside.pdf"),
      escapeLink: ws("escape.pdf"),
    };
    NodeFS.mkdirSync(ws("secrets"));
    NodeFS.mkdirSync(ws(".hidden"));
    for (const [filePath, bytes] of [
      [files.validPdf, pdfBytes],
      [files.validXlsx, xlsxBytes],
      [files.secretPdf, Buffer.from("top-secret")],
      [files.serviceAccountJson, Buffer.from('{"private_key":"secret"}')],
      [files.leakedKeyMd, Buffer.from("# Notes\nAKIAIOSFODNN7EXAMPLE\n")],
      [files.nestedSecretPdf, Buffer.from("nested-secret")],
      [files.hiddenPdf, Buffer.from("hidden-doc")],
      [files.outsidePdf, Buffer.from("outside-doc")],
    ] as const) {
      NodeFS.writeFileSync(filePath, bytes);
    }
    NodeFS.symlinkSync(files.serviceAccountJson, files.jsonSymlinkPdf);
    NodeFS.symlinkSync(files.outsidePdf, files.escapeLink);

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        NodeFS.rmSync(workspaceDir, { recursive: true, force: true });
        NodeFS.rmSync(outsideDir, { recursive: true, force: true });
      }),
    );

    const committed = Deferred.makeUnsafe<Extract<HubNodeFrame, { type: "msg.commit" }>>();
    const mockHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
          ws.send(
            JSON.stringify(
              makeInputDispatchFrame({
                dispatchId: "disp-deliv-1",
                agentId: "deliv-agent",
                assigneeAgentId: "deliv-agent",
                roomName: "交付测试群",
                senderName: "Alice",
                message: makeHubMessage(1, "user", "u-alice", "请产出 PDF 与 Excel", {
                  id: "m-1",
                  roomId: "room-deliv",
                  clientMsgId: "c-1",
                  createdAt: "2026-12-10T08:00:00.000Z",
                }),
              }),
            ),
          );
        } else if (frame.type === "msg.commit") {
          Deferred.doneUnsafe(committed, Effect.succeed(frame));
          ws.send(
            JSON.stringify({
              type: "msg.ack",
              roomId: frame.roomId,
              agentId: frame.agentId,
              clientMsgId: frame.clientMsgId,
            }),
          );
        }
      },
    });

    const projectId = ProjectId.make("proj-deliv");
    const runId = RunId.make("run-deliv-1");
    const replyText = [
      "交付完成：",
      `- [Q4方案](${files.validPdf})`,
      `- [台账](${files.validXlsx})`,
      `- [敏感](${files.secretPdf})`,
      `- [凭据JSON](${files.serviceAccountJson})`,
      `- [含密钥MD](${files.leakedKeyMd})`,
      `- [假后缀软链](${files.jsonSymlinkPdf})`,
      `- [敏感目录](${files.nestedSecretPdf})`,
      `- [隐藏](${files.hiddenPdf})`,
      `- [越界](${files.outsidePdf})`,
      `- [符号逃逸](${files.escapeLink})`,
    ].join("\n");

    const projectsLayer = Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeedSome({
          id: projectId,
          title: "交付项目",
          workspaceRoot: workspaceDir,
          repositoryIdentity: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-12-10T08:00:00.000Z",
          updatedAt: "2026-12-10T08:00:00.000Z",
        } as never),
    });
    const delivThreadId = ThreadId.make("club-hub:room-deliv:deliv-agent");
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(threadId),
          projectId,
          title: "交付测试群",
          pullRequests: [],
          issues: [],
          pendingBackgroundTasks: [],
        } as never),
      dispatch: () => Effect.succeed({ sequence: 0 } as never),
      getThreadEventSequence: () => Effect.succeed(0),
      markClubHubOwnerInput: () => Effect.void,
      sendToThread: () =>
        Effect.succeed({
          run: makeRunPayload(delivThreadId, runId, "completed", {
            userMessageId: "club-hub:disp-deliv-1",
            at: DateTime.makeUnsafe("2026-12-10T08:00:00.000Z"),
          }),
        } as never),
      streamStoredEventsFrom: () => Stream.never,
      clubHubTaskFinish: () => Effect.undefined,
      clearClubHubTaskFinish: () => Effect.void,
      getThreadRecords: (_threadId, kinds) =>
        Effect.succeed({
          runs: [],
          messages: [],
          plans: [],
          turnItems: (kinds as ReadonlyArray<string>).includes("turnItems")
            ? [
                makeTurnItem(delivThreadId, {
                  id: "item-1",
                  runId,
                  type: "assistant_message",
                  phase: "final_answer",
                  messageId: MessageId.make("msg-out-1"),
                  text: replyText,
                  streaming: false,
                }),
              ]
            : [],
        } as never),
    });
    const settingsLayer = makeAgentSettingsLayer("deliv-agent", "交付助手", {
      defaultProjectId: projectId,
      modelSelection: CLAUDE_MODEL_SELECTION,
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(mockHub.port));
      const frame = yield* Deferred.await(committed);
      expect(frame.files?.map(({ name, mimeType }) => ({ name, mimeType }))).toEqual([
        { name: "Q4方案.pdf", mimeType: "application/pdf" },
        {
          name: "台账.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ]);
      expect(Buffer.from(frame.files![0]!.dataBase64, "base64").equals(pdfBytes)).toBe(true);
      expect(Buffer.from(frame.files![1]!.dataBase64, "base64").equals(xlsxBytes)).toBe(true);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeBridgeDeps(threadsLayer, "bridge-deliv-node", "交付测试机", settingsLayer),
          projectsLayer,
          NodeServices.layer,
        ),
      ),
    );
  }),
);

it("resolveHubTaskReplyRelay 与 dispatchText 支持群任务多方 Agent [[club-ask]] / [[club-to]] 互调解析与防重名误发", () => {
  const taskAgents = [
    { id: "agent-a", name: "主责A", ownerUserId: "u-a", role: "primary" as const },
    { id: "agent-b", name: "协办B", ownerUserId: "u-b", role: "collaborator" as const },
    { id: "agent-dup-1", name: "重名助手", ownerUserId: "u-c", role: "collaborator" as const },
    { id: "agent-dup-2", name: "重名助手", ownerUserId: "u-d", role: "collaborator" as const },
  ];
  const relayCases = [
    // [[club-ask:...]] 剥离协议头并带 agentRelay: true；自动排除自身与歧义重名。
    [
      "[[club-ask:协办B, 主责A, 重名助手, agent-dup-2]]\n请核对下游接口状态。",
      "agent-a",
      taskAgents,
      {
        text: "请核对下游接口状态。",
        mentions: [
          { actorKind: "agent", actorId: "agent-b" },
          { actorKind: "agent", actorId: "agent-dup-2" },
        ],
        agentRelay: true,
      },
    ],
    // [[club-to:...]] 仅告知，不触发自动互调（agentRelay: false）。
    [
      "[[club-to:主责A]]\n数据已补充完毕，供参考。",
      "agent-b",
      taskAgents,
      {
        text: "数据已补充完毕，供参考。",
        mentions: [{ actorKind: "agent", actorId: "agent-a" }],
        agentRelay: false,
      },
    ],
    // 重启后缓存尚未填充 taskAgents 时，依然剥离内部 [[club-ask:...]] 协议头避免泄露给人类，且不误发。
    [
      "[[club-ask:协办B]]\n请补充日志。",
      "agent-a",
      undefined,
      { text: "请补充日志。", mentions: [], agentRelay: false },
    ],
    // 普通回复保持原样且不触发自动互调。
    [
      "已完成总结，请大家验收。",
      "agent-a",
      taskAgents,
      { text: "已完成总结，请大家验收。", mentions: [], agentRelay: false },
    ],
  ] as const;
  for (const [reply, selfId, agents, expected] of relayCases) {
    expect(ClubHubBridge.resolveHubTaskReplyRelay(reply, selfId, agents)).toEqual(expected);
  }

  // dispatchText 注入同伴清单、互调协议与剩余预算；触达上限时提示直接收敛。
  const baseDispatch = makeInputDispatchFrame({
    dispatchId: "d-1",
    agentId: "agent-a",
    assigneeAgentId: "agent-a",
    roomName: "联合排查",
    senderName: "Alice",
    message: makeHubMessage(1, "user", "u-a", "开始排查", {
      id: "m-1",
      roomId: "room-1",
      clientMsgId: "c-1",
      createdAt: "2026-12-10T08:00:00.000Z",
    }),
    taskAgents,
  });
  const activePrompt = ClubHubBridge.dispatchText(
    { ...baseDispatch, relayDepth: 1, relayMaxHops: 6 },
    { name: "主责A", description: "" },
  );
  expect(activePrompt).toContain("agent-b");
  expect(activePrompt).toContain("[[club-ask:");
  expect(activePrompt).toContain("1/6");

  const exhaustedPrompt = ClubHubBridge.dispatchText(
    { ...baseDispatch, relayDepth: 6, relayMaxHops: 6 },
    { name: "主责A", description: "" },
  );
  expect(exhaustedPrompt).toContain("6/6");
});

it.live(
  "非 Owner 触发群任务透传 clubUntrustedTrigger 标记，Owner 审批放行仅附加单轮放行而不冒充 Owner",
  () =>
    Effect.gen(function* () {
      const sentInputs: Array<ThreadManagement.ThreadManagementSendInput> = [];
      const ownerMarked: Array<MessageId> = [];
      const doneAll = Deferred.makeUnsafe<void>();
      const dispatchFrame = (
        dispatchId: string,
        seq: number,
        triggerFromAgentOwner: boolean,
        ownerApproved?: boolean,
      ) =>
        JSON.stringify(
          makeInputDispatchFrame({
            dispatchId,
            agentId: "agent",
            assigneeAgentId: "agent",
            senderName: triggerFromAgentOwner ? "Owner" : "同事",
            roomName: "群任务",
            message: makeHubMessage(
              seq,
              "user",
              triggerFromAgentOwner ? "u-owner" : "u-colleague",
              triggerFromAgentOwner ? "Owner 跟进" : "同事发起任务",
              {
                id: `m-${dispatchId}`,
                roomId: "room-task-sandbox",
                createdAt: "2026-12-04T10:01:00.000Z",
              },
            ),
            triggerFromAgentOwner,
            ...(ownerApproved ? { ownerApproved: true } : {}),
          }),
        );

      const mockHub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            ws.send(JSON.stringify({ type: "node.registered" }));
            ws.send(dispatchFrame("dispatch-untrusted", 2, false));
            ws.send(dispatchFrame("dispatch-owner-approved", 3, false, true));
            ws.send(dispatchFrame("dispatch-owner", 4, true));
          }
        },
      });

      const shells = new Map<ThreadId, ReturnType<typeof liveThreadShell>>();
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.never,
        getShellSnapshot: () =>
          Effect.succeed({ ...emptyShellSnapshot, threads: [...shells.values()] } as never),
        getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: () => Effect.succeed({ turnItems: [], runs: [], messages: [] } as never),
        markClubHubOwnerInput: (messageId) =>
          Effect.sync(() => {
            ownerMarked.push(messageId);
          }),
        dispatch: makeInMemoryThreadDispatch(shells),
        sendToThread: (input) =>
          Effect.sync(() => {
            sentInputs.push(input);
            if (sentInputs.length === 3) Deferred.doneUnsafe(doneAll, Effect.void);
            return {
              run: {
                id: RunId.make(`run:${sentInputs.length}`),
                ordinal: sentInputs.length,
                status: "completed",
              },
            } as never;
          }),
        streamStoredEventsFrom: () => Stream.empty,
      });

      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(mockHub.port));
        yield* Deferred.await(doneAll);
        const untrusted = sentInputs.find(
          (item) => item.messageId === "club-hub:dispatch-untrusted",
        );
        const ownerApproved = sentInputs.find(
          (item) => item.messageId === "club-hub:dispatch-owner-approved",
        );
        const owner = sentInputs.find((item) => item.messageId === "club-hub:dispatch-owner");
        expect(untrusted?.context?.clubUntrustedTrigger).toBe(true);
        expect(untrusted?.context?.clubOwnerApprovedTrigger).toBeUndefined();
        expect(ownerApproved?.context?.clubUntrustedTrigger).toBe(true);
        expect(ownerApproved?.context?.clubOwnerApprovedTrigger).toBe(true);
        expect(owner?.context?.clubUntrustedTrigger).toBeUndefined();
        expect(owner?.context?.clubOwnerApprovedTrigger).toBeUndefined();
        // 经 Owner 批准的同事请求仍不获得 Owner 身份标记
        expect(ownerMarked).toEqual([MessageId.make("club-hub:dispatch-owner")]);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "bridge-sandbox-node",
            "沙箱测试 Mac",
            makeAgentSettingsLayer("agent", "测试 Agent"),
          ),
        ),
      );
    }),
);

it.live("收到 Hub error 帧与 Node WS 异常关闭时写入不含消息正文的 trace span/event", () =>
  Effect.gen(function* () {
    const traceRecords: Array<EffectTraceRecord> = [];
    const bothRecorded = Deferred.makeUnsafe<void>();
    const checkDone = () => {
      const hasError = traceRecords.some((record) => record.name === "ClubHubBridge.hubError");
      const hasClose = traceRecords.some((record) => record.name === "ClubHubBridge.wsClose");
      if (hasError && hasClose) Deferred.doneUnsafe(bothRecorded, Effect.void);
    };
    // 故意将 minDurationMs 设得极大，验证显式 span event 确保 0ms 错误/断连事件在 server.trace.ndjson 中稳定落盘。
    const tracer = yield* makeLocalFileTracer({
      filePath: "unused-server.trace.ndjson",
      maxBytes: 1024 * 1024,
      maxFiles: 1,
      batchWindowMs: 10_000,
      minDurationMs: 60_000,
      sink: {
        filePath: "unused-server.trace.ndjson",
        push: (record) => {
          if (record.type === "effect-span") {
            traceRecords.push(record);
            checkDone();
          }
        },
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      },
    }).pipe(Effect.provide(NodeServices.layer));

    let sentOnce = false;
    const mockHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register" && !sentOnce) {
          sentOnce = true;
          ws.send(JSON.stringify({ type: "node.registered" }));
          // 模拟 Hub 500 发送 error 帧后立即强制断开 TCP，客户端应收到 1006 异常关闭码。
          ws.send(
            JSON.stringify({
              type: "error",
              code: "internal",
              message: "服务处理请求失败",
              roomId: "room-custody-trace",
              agentId: "agent",
              requestId: "req-trace-1",
            }),
            () => {
              ws.terminate();
            },
          );
        }
      },
    });

    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getShellSnapshot: () => Effect.succeed(emptyShellSnapshot as never),
      getThreadShell: () => Effect.succeed(null),
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadRecords: () => Effect.succeed({ turnItems: [], runs: [], messages: [] } as never),
      dispatch: () => Effect.void as never,
      sendToThread: () => Effect.die("unexpected sendToThread"),
      streamStoredEventsFrom: () => Stream.empty,
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        ...mockBridgeOptions(mockHub.port),
        reconnectDelay: Duration.seconds(10),
      });
      yield* Deferred.await(bothRecorded).pipe(Effect.timeout(Duration.seconds(5)));
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        Layer.merge(
          makeBridgeDeps(
            threadsLayer,
            "bridge-trace-node",
            "可观测测试 Mac",
            makeAgentSettingsLayer("agent", "测试 Agent"),
          ),
          Layer.succeed(Tracer.Tracer, tracer),
        ),
      ),
    );

    const errorSpan = traceRecords.find((record) => record.name === "ClubHubBridge.hubError");
    expect(errorSpan).toBeDefined();
    expect(errorSpan?.attributes).toMatchObject({
      code: "internal",
      roomId: "room-custody-trace",
      agentId: "agent",
      requestId: "req-trace-1",
    });
    expect(errorSpan?.attributes).not.toHaveProperty("body");
    expect(errorSpan?.attributes).not.toHaveProperty("message");
    expect(errorSpan?.events.some((event) => event.name === "hub.error")).toBe(true);

    const closeSpan = traceRecords.find((record) => record.name === "ClubHubBridge.wsClose");
    expect(closeSpan).toBeDefined();
    expect(closeSpan?.attributes).toMatchObject({ closeCode: 1006 });
    expect(closeSpan?.events.some((event) => event.name === "hub.ws.close")).toBe(true);
  }),
);

it.live(
  "retries failed or timed-out dispatch msg.commit without dropping the connection, emits dispatch.failed on rejection, and preserves finishTask on legacy Hub replay",
  Effect.fnUntraced(function* () {
    const events: string[] = [];
    const streamed: string[] = [];
    const commitAttempts = new Map<string, number>();
    const dispatchFailedFrames: Array<Extract<HubNodeFrame, { type: "dispatch.failed" }>> = [];
    let connectionCount = 0;
    const doneDeferred = Deferred.makeUnsafe<void>();
    const seenDoneRooms = new Set<string>();
    const checkAllDone = () => {
      if (
        seenDoneRooms.has("room-retry-ok") &&
        seenDoneRooms.has("room-timeout-ok") &&
        seenDoneRooms.has("room-timeout-exhaust") &&
        seenDoneRooms.has("room-nonretry") &&
        seenDoneRooms.has("room-exhaust") &&
        dispatchFailedFrames.some((frame) => frame.dispatchId === "disp-nonretry") &&
        dispatchFailedFrames.some((frame) => frame.dispatchId === "disp-timeout-exhaust") &&
        dispatchFailedFrames.some((frame) => frame.dispatchId === "disp-exhaust")
      ) {
        Deferred.doneUnsafe(doneDeferred, Effect.void);
      }
    };

    const mockHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          connectionCount += 1;
          ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
          const sendDispatch = (dispatchId: string, roomId: string, seq: number) =>
            ws.send(
              JSON.stringify(
                makeInputDispatchFrame({
                  dispatchId,
                  agentId: "retry-agent",
                  roomName: roomId,
                  roomKind: roomId === "room-retry-ok" ? "group" : "task",
                  senderName: "Alice",
                  message: makeHubMessage(seq, "user", "u-alice", `hello ${roomId}`, {
                    id: `m-${dispatchId}`,
                    roomId,
                    clientMsgId: `c-${dispatchId}`,
                    createdAt: "2026-12-10T08:00:00.000Z",
                  }),
                }),
              ),
            );
          sendDispatch("disp-retry-ok", "room-retry-ok", 1);
          sendDispatch("disp-timeout-ok", "room-timeout-ok", 2);
          sendDispatch("disp-timeout-exhaust", "room-timeout-exhaust", 3);
          sendDispatch("disp-nonretry", "room-nonretry", 4);
          sendDispatch("disp-exhaust", "room-exhaust", 5);
          return;
        }
        if (frame.type === "dispatch.failed") {
          dispatchFailedFrames.push(frame);
          checkAllDone();
          return;
        }
        if (frame.type === "msg.commit") {
          expect(frame.requestAck).toBe(true);
          const count = (commitAttempts.get(frame.clientMsgId) ?? 0) + 1;
          commitAttempts.set(frame.clientMsgId, count);
          events.push(`commit:${frame.roomId}:${frame.clientMsgId}:${count}`);
          if (frame.roomId === "room-retry-ok") {
            if (count === 1) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  code: "internal",
                  message: "temporary db failure",
                  roomId: frame.roomId,
                  agentId: frame.agentId,
                  requestId: frame.clientMsgId,
                }),
              );
            } else {
              events.push(`ack:${frame.roomId}:${count}`);
              ws.send(
                JSON.stringify({
                  type: "msg.ack",
                  roomId: frame.roomId,
                  agentId: frame.agentId,
                  clientMsgId: frame.clientMsgId,
                }),
              );
            }
            return;
          }
          if (frame.roomId === "room-timeout-ok") {
            // Attempt 1 intentionally omits msg.ack to trigger single-commit ack timeout.
            if (count >= 2) {
              events.push(`ack:${frame.roomId}:${count}`);
              ws.send(
                JSON.stringify({
                  type: "msg.ack",
                  roomId: frame.roomId,
                  agentId: frame.agentId,
                  clientMsgId: frame.clientMsgId,
                }),
              );
            }
            return;
          }
          if (frame.roomId === "room-timeout-exhaust") {
            // Never sends msg.ack across all 3 attempts while keeping WS connected.
            return;
          }
          if (frame.roomId === "room-nonretry") {
            ws.send(
              JSON.stringify({
                type: "error",
                code: "invalid",
                message: "room archived",
                roomId: frame.roomId,
                agentId: frame.agentId,
                requestId: frame.clientMsgId,
              }),
            );
            return;
          }
          if (frame.roomId === "room-exhaust") {
            ws.send(
              JSON.stringify({
                type: "error",
                code: "internal",
                message: "persistent db failure",
                roomId: frame.roomId,
                agentId: frame.agentId,
                requestId: frame.clientMsgId,
              }),
            );
          }
          return;
        }
        if (frame.type === "stream.delta" && frame.roomId === "room-retry-ok")
          streamed.push(frame.delta);
        if (frame.type === "stream.delta" && frame.done) {
          events.push(`done:${frame.roomId}`);
          seenDoneRooms.add(frame.roomId);
          checkAllDone();
        }
      },
    });

    const projectId = ProjectId.make("proj-retry");
    const runByThread = new Map<string, RunId>();
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(threadId),
          projectId,
          title: String(threadId),
          pullRequests: [],
          issues: [],
          pendingBackgroundTasks: [],
        } as never),
      dispatch: () => Effect.succeed({ sequence: 0 } as never),
      getThreadEventSequence: () => Effect.succeed(0),
      markClubHubOwnerInput: () => Effect.void,
      sendToThread: ({ threadId, messageId }) => {
        const runId = RunId.make(`run-${String(messageId)}`);
        runByThread.set(String(threadId), runId);
        return Effect.succeed({
          run: makeRunPayload(
            threadId,
            runId,
            threadId.includes(":room-retry-ok:") ? "running" : "completed",
            {
              userMessageId: String(messageId),
              at: DateTime.makeUnsafe("2026-12-10T08:00:00.000Z"),
            },
          ),
        } as never);
      },
      streamStoredEventsFrom: ({ threadId }: { readonly threadId?: ThreadId } = {}) => {
        if (threadId === undefined) return Stream.empty;
        const runId = runByThread.get(threadId)!;
        return Stream.make(
          {
            sequence: 1,
            event: {
              type: "turn-item.updated" as const,
              id: EventId.make("event-commentary"),
              threadId,
              occurredAt: DEFAULT_NOW,
              payload: makeTurnItem(threadId, {
                id: TurnItemId.make("item-commentary"),
                runId,
                type: "assistant_message",
                phase: "commentary",
                text: "私有过程 /tmp/private.json",
                streaming: false,
              }),
            },
          },
          { sequence: 2, event: makeRunUpdatedEvent(threadId, runId, "completed") },
        ) as never;
      },
      clubHubTaskFinish: () => Effect.undefined,
      clearClubHubTaskFinish: () => Effect.void,
      getThreadRecords: (threadId, kinds) => {
        const runId = runByThread.get(String(threadId)) ?? RunId.make("run-unknown");
        return Effect.succeed({
          runs: [],
          messages: [],
          plans: [],
          turnItems: (kinds as ReadonlyArray<string>).includes("turnItems")
            ? [
                makeTurnItem(threadId, {
                  id: `item-${String(runId)}`,
                  runId,
                  type: "assistant_message",
                  phase: "final_answer",
                  messageId: MessageId.make(`msg-${String(runId)}`),
                  text: `reply for ${String(threadId)}`,
                  streaming: false,
                }),
              ]
            : [],
        } as never);
      },
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        ...mockBridgeOptions(mockHub.port),
        commitAckTimeout: Duration.millis(60),
        commitRetryDelaysMs: [20, 40],
      });
      yield* Deferred.await(doneDeferred).pipe(Effect.timeout(Duration.seconds(5)));
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          threadsLayer,
          "bridge-retry-node",
          "重送测试 Mac",
          makeAgentSettingsLayer("retry-agent", "重送测试 Agent", {
            defaultProjectId: projectId,
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        ),
      ),
    );

    // Single-commit ack timeout retried on the SAME WebSocket without terminating the connection.
    expect(connectionCount).toBe(1);
    expect(commitAttempts.get("disp-timeout-ok")).toBe(2);
    expect(events.indexOf("done:room-timeout-ok")).toBeGreaterThan(
      events.indexOf("ack:room-timeout-ok:2"),
    );
    // Transient 500 retried with same clientMsgId and succeeded on attempt 2; done emitted only after ack.
    expect(streamed).toEqual(["", ""]);
    expect(commitAttempts.get("disp-retry-ok")).toBe(2);
    expect(events.indexOf("ack:room-retry-ok:2")).toBeGreaterThan(-1);
    expect(events.indexOf("done:room-retry-ok")).toBeGreaterThan(
      events.indexOf("ack:room-retry-ok:2"),
    );
    // Non-retryable 4xx stopped on attempt 1 AND transitioned Hub dispatch to terminal failed state.
    expect(commitAttempts.get("disp-nonretry")).toBe(1);
    expect(dispatchFailedFrames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "dispatch.failed",
          dispatchId: "disp-nonretry",
          roomId: "room-nonretry",
          agentId: "retry-agent",
          message: "room archived",
        }),
      ]),
    );
    // Exhausted ack timeouts (3 attempts) keep WS alive AND emit dispatch.failed so Hub does not stay stuck in acked.
    expect(commitAttempts.get("disp-timeout-exhaust")).toBe(3);
    expect(dispatchFailedFrames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "dispatch.failed",
          dispatchId: "disp-timeout-exhaust",
          roomId: "room-timeout-exhaust",
          agentId: "retry-agent",
        }),
      ]),
    );
    // Persistent 500 exhausted after 1 initial + 2 retries = 3 attempts AND emits dispatch.failed fallback.
    expect(commitAttempts.get("disp-exhaust")).toBe(3);
    expect(dispatchFailedFrames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "dispatch.failed",
          dispatchId: "disp-exhaust",
          roomId: "room-exhaust",
          agentId: "retry-agent",
          message: "persistent db failure",
        }),
      ]),
    );

    // Legacy Hub (no commitAck): finishTask MUST survive disconnect + replay and only clear after task.status confirmation.
    const legacyCommits: Array<Extract<HubNodeFrame, { type: "msg.commit" }>> = [];
    const finishClearedDeferred = Deferred.makeUnsafe<void>();
    let legacyFinishPending = true;
    let legacyConn = 0;
    const legacyHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          legacyConn += 1;
          // Legacy Hub omits commitAck.
          ws.send(JSON.stringify({ type: "node.registered" }));
          ws.send(
            JSON.stringify(
              makeInputDispatchFrame({
                dispatchId: "disp-legacy-finish",
                agentId: "retry-agent",
                roomName: "room-legacy-task",
                roomKind: "task",
                assigneeAgentId: "retry-agent",
                senderName: "Alice",
                message: makeHubMessage(1, "user", "u-alice", "finish this task", {
                  id: "m-legacy-finish",
                  roomId: "room-legacy-task",
                  clientMsgId: "c-legacy-finish",
                  createdAt: "2026-12-10T08:00:00.000Z",
                }),
              }),
            ),
          );
          return;
        }
        if (frame.type === "msg.commit") {
          legacyCommits.push(frame);
          if (legacyConn === 1) {
            // Simulate drop before Hub persisted the first commit.
            ws.close(1011, "drop-before-commit");
          } else {
            ws.send(
              JSON.stringify({
                type: "task.status",
                roomId: frame.roomId,
                agentId: frame.agentId,
                taskStatus: "done",
              }),
            );
          }
        }
      },
    });

    const legacyRunId = RunId.make("run-legacy-finish");
    const legacyThreadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.never,
      getShellSnapshot: () => Effect.succeed(emptyShellSnapshot as never),
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(threadId),
          projectId,
          title: "Legacy Task",
          pullRequests: [],
          issues: [],
          pendingBackgroundTasks: [],
        } as never),
      dispatch: () => Effect.succeed({ sequence: 0 } as never),
      getThreadEventSequence: () => Effect.succeed(0),
      markClubHubOwnerInput: () => Effect.void,
      sendToThread: ({ threadId, messageId }) =>
        Effect.succeed({
          run: makeRunPayload(threadId, legacyRunId, "completed", {
            userMessageId: String(messageId),
            at: DateTime.makeUnsafe("2026-12-10T08:00:00.000Z"),
          }),
        } as never),
      streamStoredEventsFrom: () => Stream.never,
      clubHubTaskFinish: (runId) =>
        Effect.succeed(
          runId === legacyRunId && legacyFinishPending ? ("done" as const) : undefined,
        ),
      clearClubHubTaskFinish: (runId) =>
        Effect.sync(() => {
          if (runId === legacyRunId) {
            legacyFinishPending = false;
            Deferred.doneUnsafe(finishClearedDeferred, Effect.void);
          }
        }),
      getThreadRecords: (threadId, kinds) =>
        Effect.succeed({
          runs: [],
          messages: [],
          plans: [],
          turnItems: (kinds as ReadonlyArray<string>).includes("turnItems")
            ? [
                makeTurnItem(threadId, {
                  id: "item-legacy-finish",
                  runId: legacyRunId,
                  type: "assistant_message",
                  phase: "final_answer",
                  messageId: MessageId.make("msg-legacy-finish"),
                  text: "Task done",
                  streaming: false,
                }),
              ]
            : [],
        } as never),
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start({
        ...mockBridgeOptions(legacyHub.port),
        reconnectDelay: Duration.millis(20),
      });
      yield* Deferred.await(finishClearedDeferred).pipe(Effect.timeout(Duration.seconds(5)));
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          legacyThreadsLayer,
          "bridge-legacy-node",
          "旧协议重放测试 Mac",
          makeAgentSettingsLayer("retry-agent", "重送测试 Agent", {
            defaultProjectId: projectId,
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        ),
      ),
    );

    expect(legacyCommits).toHaveLength(2);
    expect(legacyCommits[0]?.finishTask).toBe("done");
    expect(legacyCommits[1]?.finishTask).toBe("done");
    expect(legacyCommits[1]?.clientMsgId).toBe(legacyCommits[0]?.clientMsgId);
    expect(legacyFinishPending).toBe(false);

    // Continuation reply (no dispatchId): when all ack retries exhaust, MUST terminate WS so
    // reconnect replay delivers the pending receipt with the exact same original clientMsgId.
    const contThreadId = ThreadId.make("club-hub:room-cont-replay:retry-agent");
    const contRunId = RunId.make("run-cont-replay");
    const contCommits: Array<{
      conn: number;
      frame: Extract<HubNodeFrame, { type: "msg.commit" }>;
    }> = [];
    const contDispatchFailed: Array<HubNodeFrame> = [];
    const contDelivered = Deferred.makeUnsafe<void>();
    const contSubscribed = Deferred.makeUnsafe<void>();
    const contRegistered = Deferred.makeUnsafe<void>();
    const contEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    let contConn = 0;

    const contHub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          contConn += 1;
          ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
          if (contConn === 1) {
            Deferred.doneUnsafe(contRegistered, Effect.void);
          }
          return;
        }
        if (frame.type === "dispatch.failed") {
          contDispatchFailed.push(frame);
          return;
        }
        if (frame.type === "msg.commit") {
          contCommits.push({ conn: contConn, frame });
          if (contConn >= 2) {
            ws.send(
              JSON.stringify({
                type: "msg.ack",
                roomId: frame.roomId,
                agentId: frame.agentId,
                clientMsgId: frame.clientMsgId,
              }),
            );
          }
          // On conn 1, drop all acks so all 3 attempts exhaust and trigger reconnect replay.
        } else if (frame.type === "stream.delta" && frame.done && contConn >= 2) {
          Deferred.doneUnsafe(contDelivered, Effect.void);
        }
      },
    });

    const contNow = yield* DateTime.now;
    const contRunPayload = makeRunPayload(contThreadId, contRunId, "completed", {
      userMessageId: "local-continuation-msg",
      at: contNow,
    });
    const contShell = {
      ...liveThreadShell(contThreadId, { activeRunId: null }),
      projectId,
      title: "Continuation Task",
      status: "completed" as const,
      latestRunId: contRunId,
      latestRunCompletedAt: contNow,
      pullRequests: [],
      issues: [],
      pendingBackgroundTasks: [],
      club: { kind: "task" as const, agentId: "retry-agent", hubRoomId: "room-cont-replay" },
    };
    const contThreadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.unwrap(
        PubSub.subscribe(contEvents).pipe(
          Effect.tap(() => Deferred.succeed(contSubscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
      getShellSnapshot: () =>
        Effect.succeed({
          ...emptyShellSnapshot,
          threads: [contShell],
        } as never),
      getThreadShell: (threadId) =>
        Effect.succeed((threadId === contThreadId ? contShell : null) as never),
      getThreadEventSequence: () => Effect.succeed(0),
      streamStoredEventsFrom: () => Stream.never,
      clubHubTaskFinish: () => Effect.undefined,
      clearClubHubTaskFinish: () => Effect.void,
      getThreadRecords: (threadId, kinds, filters) =>
        Effect.succeed({
          runs: (kinds as ReadonlyArray<string>).includes("runs") ? [contRunPayload] : [],
          messages: (kinds as ReadonlyArray<string>).includes("messages")
            ? (filters?.messageIds ?? []).map((id) => ({
                id,
                role: "user",
                createdBy: "user",
              }))
            : [],
          plans: [],
          turnItems: (kinds as ReadonlyArray<string>).includes("turnItems")
            ? [
                makeTurnItem(threadId, {
                  id: "item-cont-replay",
                  runId: contRunId,
                  type: "assistant_message",
                  phase: "final_answer",
                  messageId: MessageId.make("msg-cont-replay"),
                  text: "continuation reply recovered after reconnect",
                  streaming: false,
                }),
              ]
            : [],
        } as never),
    });

    const contReceipts = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (thread_id, run_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (
          ${contRunPayload.threadId}, ${contRunPayload.id}, 1, 'claudeAgent', 'completed',
          ${DateTime.formatIso(contRunPayload.requestedAt)},
          ${DateTime.formatIso(contRunPayload.completedAt!)}, ${JSON.stringify(contRunPayload)}
        )
      `;
      const bridge = yield* ClubHubBridge.start({
        ...mockBridgeOptions(contHub.port),
        commitAckTimeout: Duration.millis(50),
        commitRetryDelaysMs: [20, 40],
        reconnectDelay: Duration.millis(20),
      });
      yield* Deferred.await(contSubscribed);
      yield* Deferred.await(contRegistered);
      yield* Deferred.await(contDelivered).pipe(Effect.timeout(Duration.seconds(5)));
      yield* Fiber.interrupt(bridge);
      return yield* sql<{ readonly run_id: string }>`SELECT run_id FROM club_hub_reply_receipts`;
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          contThreadsLayer,
          "bridge-cont-node",
          "续跑重放测试 Mac",
          makeAgentSettingsLayer("retry-agent", "重送测试 Agent", {
            defaultProjectId: projectId,
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        ),
      ),
    );

    const conn1Commits = contCommits.filter((c) => c.conn === 1);
    const conn2Commits = contCommits.filter((c) => c.conn === 2);
    expect(contConn).toBeGreaterThanOrEqual(2);
    expect(conn1Commits).toHaveLength(3);
    expect(conn2Commits).toHaveLength(1);
    expect(conn1Commits.every((c) => c.frame.dispatchId === undefined)).toBe(true);
    expect(conn2Commits[0]?.frame.dispatchId).toBeUndefined();
    expect(conn2Commits[0]?.frame.clientMsgId).toBe(conn1Commits[0]?.frame.clientMsgId);
    expect(contDispatchFailed).toEqual([]);
    expect(contReceipts).toEqual([{ run_id: String(contRunId) }]);
  }),
);

it.live("三个已进同一轮的派发只提交一条回复，断线重送继续使用同一主派发和吸收列表", () =>
  Effect.gen(function* () {
    const agentId = "steer-agent";
    const threadId = ThreadId.make(`club-hub:steer-room:${agentId}`);
    const ids = ["steer-first", "steer-second", "steer-third"];
    const runId = RunId.make("shared-run");
    const run = makeRunPayload(threadId, runId, "running", {
      userMessageId: `club-hub:${ids[0]}`,
    });
    const finished = { ...run, status: "completed" as const, completedAt: DEFAULT_NOW };
    const terminal = Deferred.makeUnsafe<void>();
    const committed = Deferred.makeUnsafe<void>();
    const commits: Array<Extract<HubNodeFrame, { type: "msg.commit" }>> = [];
    const modes: string[] = [];
    const starts: string[] = [];
    const received = new Set<number>();
    let connections = 0;
    const hub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          connections += 1;
          ws.send(
            JSON.stringify({
              type: "node.registered",
              commitAck: true,
              absorbedDispatches: true,
              publicToolReplies: true,
            }),
          );
          ids.forEach((dispatchId, index) =>
            ws.send(
              JSON.stringify(
                makeInputDispatchFrame({
                  dispatchId,
                  agentId,
                  roomKind: "group",
                  triggerFromAgentOwner: true,
                  message: makeHubMessage(index + 1, "user", "owner", dispatchId, {
                    roomId: "steer-room",
                  }),
                }),
              ),
            ),
          );
        }
        if (frame.type === "stream.delta" && frame.status === "运行中…") starts.push(frame.runId);
        if (frame.type === "reaction.toggle" && frame.emoji === "👀" && frame.active) {
          received.add(frame.messageSeq);
          if (received.size === ids.length) Deferred.doneUnsafe(terminal, Effect.void);
        }
        if (frame.type === "msg.commit") {
          commits.push(frame);
          if (connections === 1) {
            ws.close(1011, "commit not acknowledged");
          } else {
            ws.send(
              JSON.stringify({
                type: "msg.ack",
                roomId: frame.roomId,
                agentId: frame.agentId,
                clientMsgId: frame.clientMsgId,
              }),
            );
          }
        }
        if (frame.type === "stream.delta" && frame.done && connections > 1) {
          Deferred.doneUnsafe(committed, Effect.void);
        }
      },
    });
    const accepted = new Map<string, { id: MessageId; context: unknown }>();
    const threadsLayer = makeMockThreadsLayer({
      getThreadShell: () =>
        Effect.succeed({ ...liveThreadShell(threadId), projectId: ProjectId.make("project:club") }),
      getThreadEventSequence: () => Effect.succeed(0),
      markClubHubOwnerInput: () => Effect.void,
      clubHubTaskFinish: () => Effect.undefined,
      clearClubHubTaskFinish: () => Effect.void,
      sendToThread: (input) =>
        Effect.sync(() => {
          modes.push(input.mode);
          accepted.set(input.messageId, { id: input.messageId, context: input.context });
          return { run: connections > 1 ? finished : run } as never;
        }),
      getThreadRecords: (_id, kinds) =>
        Effect.succeed({
          runs: [],
          messages: [...accepted.values()],
          plans: [],
          turnItems: (kinds as ReadonlyArray<string>).includes("turnItems")
            ? [
                makeTurnItem(threadId, {
                  id: "private-steer-commentary",
                  runId,
                  type: "assistant_message",
                  phase: "commentary",
                  text: "本机私有进度",
                  streaming: false,
                }),
                makeTurnItem(threadId, {
                  id: "combined-steer-reply",
                  runId,
                  type: "assistant_message",
                  phase: "final_answer",
                  text: "合并处理完成",
                  streaming: false,
                }),
              ]
            : [],
        } as never),
      streamStoredEventsFrom: () =>
        Stream.fromEffect(
          Deferred.await(terminal).pipe(
            Effect.as({
              sequence: 1,
              event: { ...makeRunUpdatedEvent(threadId, runId), payload: finished },
            } as never),
          ),
        ).pipe(Stream.concat(Stream.never)),
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
      yield* Deferred.await(committed);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          threadsLayer,
          "steer-node",
          "验收节点",
          makeAgentSettingsLayer(agentId, "验收 Agent"),
        ),
      ),
    );
    expect(modes.slice(0, 3)).toEqual(["auto", "auto", "auto"]);
    expect(starts).toHaveLength(1);
    expect(commits).toHaveLength(2);
    expect(commits[1]).toEqual(commits[0]);
    expect(commits[0]).toMatchObject({
      dispatchId: ids[0],
      clientMsgId: expect.stringMatching(/^run_[0-9a-f]{64}$/),
      absorbedDispatchIds: ids.slice(1),
      body: { text: "合并处理完成" },
    });
  }),
);

it.live("本机任务真人发言重连补发，历史、引导失败前的旧消息更新和自动唤醒不被公开", () =>
  Effect.gen(function* () {
    const agentId = "owner-sync-agent";
    const hubRoomId = "owner-sync-room";
    const threadId = ThreadId.make(`club-hub:${hubRoomId}:${agentId}`);
    const shell = {
      ...liveThreadShell(threadId),
      club: { kind: "task", agentId, hubRoomId } as const,
    };
    const message = (id: string, text: string, wake = false) =>
      ({
        id: MessageId.make(id),
        threadId,
        runId: RunId.make("owner-sync-run"),
        nodeId: null,
        role: "user",
        text,
        context: {
          version: 1,
          records: [],
          clubMemoryInput: { ownerScopeId: "test-owner" },
          ...(wake ? { clubInternalWake: { kind: "watch" } } : {}),
        },
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        streaming: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }) as const;
    const old = message("before-upgrade", "升级前的私有历史");
    const initial = message("new-owner-start", "本机启动");
    const steer = message("new-owner-steer", "本机引导");
    const privateWake = message("wake", "本机私有唤醒", true);
    const frames: Array<Extract<HubNodeFrame, { type: "owner.msg.commit" }>> = [];
    const ackedSteer = Deferred.makeUnsafe<void>();
    const hub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          ws.send(
            JSON.stringify({ type: "node.registered", commitAck: true, ownerMessageCommit: true }),
          );
        }
        if (frame.type !== "owner.msg.commit") return;
        frames.push(frame);
        if (frames.length === 1) {
          ws.close(1011, "Owner commit not acknowledged");
          return;
        }
        ws.send(
          JSON.stringify({
            type: "msg.ack",
            roomId: frame.roomId,
            agentId: frame.agentId,
            clientMsgId: frame.clientMsgId,
          }),
        );
        if (frame.body.text === steer.text) Deferred.doneUnsafe(ackedSteer, Effect.void);
      },
    });
    const threadsLayer = makeMockThreadsLayer({
      getShellSnapshot: () => Effect.succeed({ ...emptyShellSnapshot, threads: [shell] } as never),
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadRecords: (_threadId, fields, filter) =>
        Effect.succeed({
          runs: [],
          messages: (fields as ReadonlyArray<string>).includes("messages")
            ? [old, initial, steer, privateWake].filter(({ id }) =>
                filter?.messageIds?.includes(id),
              )
            : [],
        } as never),
      streamStoredEventsFrom: () => Stream.never,
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = initial.createdAt;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, 'project:club', 'Owner 消息', 'codex', 'full-access', 'default', ${now}, ${now}, ${JSON.stringify(shell)})
      `;
      // A historical message may receive a fresh event when a held input is promoted.
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${old.id}, ${threadId}, 'user', 0, ${now}, ${now}, ${JSON.stringify(old)})
      `;
      for (const [index, payload] of [old, initial, steer, privateWake].entries()) {
        yield* sql`
          INSERT INTO orchestration_events
            (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
             actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${`event:${payload.id}`}, 'thread', ${threadId}, ${index + 1}, 'message.updated',
            ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2)
        `;
      }
      const pending = sql<{ message_id: string }>`
        SELECT message_id FROM club_hub_owner_messages ORDER BY sequence
      `;
      expect((yield* pending).map(({ message_id }) => message_id)).toEqual([
        initial.id,
        steer.id,
        privateWake.id,
      ]);
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
      yield* Deferred.await(ackedSteer);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          threadsLayer,
          "owner-sync-node",
          "验收节点",
          makeAgentSettingsLayer(agentId, "验收 Agent"),
        ),
      ),
    );
    expect(frames.map(({ body }) => body.text)).toEqual([initial.text, initial.text, steer.text]);
    expect(frames[0]).toEqual(frames[1]);
    expect(frames[2]?.clientMsgId).toMatch(/^owner_[0-9a-f]{64}$/);
  }),
);

it.live(
  "queued 轮次不抢发「运行中…」，切出 queued 后才推流，且子代理运行期间对外展示「子 Agent 工作中…」",
  () =>
    Effect.gen(function* () {
      const agentId = "queue-subagent-agent";
      const roomId = "queue-subagent-room";
      const threadId = ThreadId.make(`club-hub:${roomId}:${agentId}`);
      const runId = RunId.make("run-queued-2");
      const now = DEFAULT_NOW;
      const runEvents = yield* PubSub.unbounded<{
        readonly sequence: number;
        readonly event: OrchestrationV2DomainEvent;
      }>();
      const subscribedRunEvents = Deferred.makeUnsafe<void>();
      const deltas: Array<Extract<HubNodeFrame, { type: "stream.delta" }>> = [];
      const firstRunningDelta = Deferred.makeUnsafe<void>();
      const subagentWorkingDelta = Deferred.makeUnsafe<void>();
      const subagentResumedDelta = Deferred.makeUnsafe<void>();
      const committed = Deferred.makeUnsafe<void>();
      const hub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            ws.send(
              JSON.stringify(
                makeInputDispatchFrame({
                  dispatchId: "disp-queued-2",
                  agentId,
                  roomKind: "task",
                  roomName: "排队测试任务",
                  assigneeAgentId: agentId,
                  senderName: "同事",
                  message: makeHubMessage(2, "user", "peer-user", "第二条消息", {
                    roomId,
                  }),
                }),
              ),
            );
            return;
          }
          if (frame.type === "stream.delta" && frame.roomId === roomId) {
            deltas.push(frame);
            if (frame.status === "运行中…" && !Deferred.isDoneUnsafe(firstRunningDelta)) {
              Deferred.doneUnsafe(firstRunningDelta, Effect.void);
            } else if (
              frame.status === "子 Agent 工作中…" &&
              !Deferred.isDoneUnsafe(subagentWorkingDelta)
            ) {
              Deferred.doneUnsafe(subagentWorkingDelta, Effect.void);
            } else if (
              frame.status === "运行中…" &&
              Deferred.isDoneUnsafe(subagentWorkingDelta) &&
              !Deferred.isDoneUnsafe(subagentResumedDelta)
            ) {
              Deferred.doneUnsafe(subagentResumedDelta, Effect.void);
            }
            return;
          }
          if (frame.type === "msg.commit" && frame.roomId === roomId) {
            ws.send(
              JSON.stringify({
                type: "msg.ack",
                roomId: frame.roomId,
                agentId: frame.agentId,
                clientMsgId: frame.clientMsgId,
              }),
            );
            Deferred.doneUnsafe(committed, Effect.void);
          }
        },
      });
      const queuedRun = {
        ...makeRunPayload(threadId, runId, "running", {
          userMessageId: "club-hub:disp-queued-2",
        }),
        status: "queued" as const,
        startedAt: null,
      };
      const finalAnswerItem = makeTurnItem(
        threadId,
        {
          id: TurnItemId.make("item-final-2"),
          runId,
          nodeId: NodeId.make("node-run-2"),
          status: "completed",
          completedAt: now,
          type: "assistant_message",
          phase: "final_answer",
          messageId: MessageId.make("msg-final-2"),
          text: "第二条已处理完成",
          streaming: false,
        },
        now,
      );
      const subagentItem = (itemStatus: "running" | "completed") =>
        makeTurnItem(
          threadId,
          {
            id: TurnItemId.make("item-sub-1"),
            runId,
            nodeId: NodeId.make("node-run-2"),
            status: itemStatus,
            ...(itemStatus === "completed" ? { completedAt: now } : {}),
            type: "subagent",
            subagentId: NodeId.make("sub-node-1"),
            origin: "app_owned",
            driver: "claudeAgent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("child-sub-1"),
            prompt: "排查日志",
            result: itemStatus === "completed" ? "已排查" : null,
          },
          now,
        );
      let currentRunStatus: "queued" | "running" | "completed" = "queued";
      let runEventSubscribers = 0;
      const threadsLayer = makeMockThreadsLayer({
        getThreadShell: () =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            projectId: ProjectId.make("project:club"),
            activeRunId: currentRunStatus === "running" ? runId : null,
            latestRunId: runId,
            club: { kind: "task", agentId, hubRoomId: roomId },
          }),
        getThreadEventSequence: () => Effect.succeed(1),
        markClubHubOwnerInput: () => Effect.void,
        clubHubTaskFinish: () => Effect.undefined,
        clearClubHubTaskFinish: () => Effect.void,
        sendToThread: () =>
          Effect.succeed({
            run: queuedRun,
            message: { id: queuedRun.userMessageId },
          } as never),
        getThreadRecords: (_tid, fields, filter) =>
          Effect.succeed({
            runs:
              (fields as ReadonlyArray<string>).includes("runs") &&
              currentRunStatus !== "completed" &&
              (!filter?.runStatuses || filter.runStatuses.includes(currentRunStatus))
                ? [{ ...queuedRun, status: currentRunStatus }]
                : [],
            messages: [],
            plans: [],
            turnItems:
              (fields as ReadonlyArray<string>).includes("turnItems") &&
              currentRunStatus === "completed"
                ? [finalAnswerItem]
                : [],
          } as never),
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            PubSub.subscribe(runEvents).pipe(
              Effect.tap(() => {
                runEventSubscribers += 1;
                if (runEventSubscribers >= 2) {
                  Deferred.doneUnsafe(subscribedRunEvents, Effect.void);
                }
                return Effect.void;
              }),
              Effect.map(Stream.fromSubscription),
            ),
          ) as never,
      });
      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
        yield* Deferred.await(subscribedRunEvents);
        // 仍在 queued 期间绝不提前发送「运行中…」。
        expect(deltas).toEqual([]);

        // 切出 queued 进入 running 后才推送「运行中…」。
        currentRunStatus = "running";
        yield* PubSub.publish(runEvents, {
          sequence: 2,
          event: {
            ...makeRunUpdatedEvent(threadId, runId, "completed", {
              occurredAt: now,
              providerInstanceId: ProviderInstanceId.make("codex"),
              rootNodeId: NodeId.make("node-run-2"),
            }),
            payload: { ...queuedRun, status: "running" as const, startedAt: now },
          } as OrchestrationV2DomainEvent,
        });
        yield* Deferred.await(firstRunningDelta);

        // 子代理启动 -> 对外状态切到「子 Agent 工作中…」，子代理结束 -> 切回「运行中…」。
        yield* PubSub.publish(runEvents, {
          sequence: 3,
          event: {
            id: EventId.make("ev-sub-start"),
            threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: subagentItem("running"),
          },
        });
        yield* Deferred.await(subagentWorkingDelta);

        yield* PubSub.publish(runEvents, {
          sequence: 4,
          event: {
            id: EventId.make("ev-sub-done"),
            threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: subagentItem("completed"),
          },
        });
        yield* Deferred.await(subagentResumedDelta);

        currentRunStatus = "completed";
        yield* PubSub.publish(runEvents, {
          sequence: 5,
          event: makeRunUpdatedEvent(threadId, runId, "completed", {
            occurredAt: now,
            providerInstanceId: ProviderInstanceId.make("codex"),
            rootNodeId: NodeId.make("node-run-2"),
          }),
        });
        yield* Deferred.await(committed);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "queue-subagent-node",
            "排队验收节点",
            makeAgentSettingsLayer(agentId, "排队 Agent"),
          ),
        ),
      );
      expect(deltas.map((frame) => frame.status).filter(Boolean)).toEqual([
        "运行中…",
        "子 Agent 工作中…",
        "运行中…",
      ]);
    }),
);

it.live("晚接入运行中轮次时补扫已有活跃子代理，且多子代理并行时透出数量并在结束时平滑回退", () =>
  Effect.gen(function* () {
    const agentId = "multi-subagent-agent";
    const roomId = "multi-subagent-room";
    const threadId = ThreadId.make(`club-hub:${roomId}:${agentId}`);
    const runId = RunId.make("run-multi-sub");
    const now = DEFAULT_NOW;
    const deltas: Array<{ readonly status?: string }> = [];
    const initialSubagentDelta = Deferred.makeUnsafe<void>();
    const twoSubagentsDelta = Deferred.makeUnsafe<void>();
    const approvalWaitingDelta = Deferred.makeUnsafe<void>();
    const approvalResumedTwoSubagentsDelta = Deferred.makeUnsafe<void>();
    const backToOneDelta = Deferred.makeUnsafe<void>();
    const backToRunningDelta = Deferred.makeUnsafe<void>();
    const committed = Deferred.makeUnsafe<void>();
    const hub = yield* acquireMockNodeHub({
      onFrame: (frame, ws) => {
        if (frame.type === "node.register") {
          ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
          ws.send(
            JSON.stringify(
              makeInputDispatchFrame({
                dispatchId: "disp-multi-sub",
                agentId,
                roomKind: "task",
                roomName: "多子代理验收任务",
                assigneeAgentId: agentId,
                senderName: "同事",
                message: makeHubMessage(2, "user", "peer-user", "请并行排查", { roomId }),
              }),
            ),
          );
          return;
        }
        if (frame.type === "stream.delta" && frame.roomId === roomId) {
          deltas.push(frame);
          if (frame.status === "子 Agent 工作中…" && !Deferred.isDoneUnsafe(initialSubagentDelta)) {
            Deferred.doneUnsafe(initialSubagentDelta, Effect.void);
          } else if (
            frame.status === "2 个子 Agent 工作中…" &&
            !Deferred.isDoneUnsafe(twoSubagentsDelta)
          ) {
            Deferred.doneUnsafe(twoSubagentsDelta, Effect.void);
          } else if (
            Deferred.isDoneUnsafe(twoSubagentsDelta) &&
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(approvalWaitingDelta)
          ) {
            Deferred.doneUnsafe(approvalWaitingDelta, Effect.void);
          } else if (
            Deferred.isDoneUnsafe(approvalWaitingDelta) &&
            frame.status === "2 个子 Agent 工作中…" &&
            !Deferred.isDoneUnsafe(approvalResumedTwoSubagentsDelta)
          ) {
            Deferred.doneUnsafe(approvalResumedTwoSubagentsDelta, Effect.void);
          } else if (
            Deferred.isDoneUnsafe(approvalResumedTwoSubagentsDelta) &&
            frame.status === "子 Agent 工作中…" &&
            !Deferred.isDoneUnsafe(backToOneDelta)
          ) {
            Deferred.doneUnsafe(backToOneDelta, Effect.void);
          } else if (
            Deferred.isDoneUnsafe(backToOneDelta) &&
            frame.status === "运行中…" &&
            !Deferred.isDoneUnsafe(backToRunningDelta)
          ) {
            Deferred.doneUnsafe(backToRunningDelta, Effect.void);
          }
          return;
        }
        if (frame.type === "msg.commit" && frame.roomId === roomId) {
          ws.send(
            JSON.stringify({
              type: "msg.ack",
              roomId: frame.roomId,
              agentId: frame.agentId,
              clientMsgId: frame.clientMsgId,
            }),
          );
          Deferred.doneUnsafe(committed, Effect.void);
        }
      },
    });
    const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const domainSubscribed = Deferred.makeUnsafe<void>();
    const runEvents = yield* PubSub.unbounded<{
      readonly sequence: number;
      readonly event: OrchestrationV2DomainEvent;
    }>();
    const subscribed = Deferred.makeUnsafe<void>();
    const makeSub = (id: string, itemStatus: "running" | "completed") =>
      makeTurnItem(
        threadId,
        {
          id: TurnItemId.make(id),
          runId,
          nodeId: NodeId.make("node-multi-sub"),
          status: itemStatus,
          ...(itemStatus === "completed" ? { completedAt: now } : {}),
          type: "subagent",
          subagentId: NodeId.make(`sub-${id}`),
          origin: "app_owned",
          driver: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make(`child-${id}`),
          prompt: "并行排查",
          result: itemStatus === "completed" ? "完成" : null,
        },
        now,
      );
    const runningRun = {
      ...makeRunPayload(threadId, runId, "running", {
        userMessageId: "club-hub:disp-multi-sub",
      }),
      ordinal: 1,
      rootNodeId: NodeId.make("node-multi-sub"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running" as const,
    };
    const finalReplyItem = makeTurnItem(
      threadId,
      {
        id: TurnItemId.make("item-multi-reply"),
        runId,
        nodeId: NodeId.make("node-multi-sub"),
        status: "completed",
        completedAt: now,
        type: "assistant_message",
        messageId: MessageId.make("msg-multi-reply"),
        text: "并行排查已完成",
        streaming: false,
      },
      now,
    );
    let completedRun = false;
    let runEventSubscribers = 0;
    let activeSubIds = ["item-sub-seed"];
    let pendingApproval: {
      readonly id: RuntimeRequestId;
      readonly kind: "command";
      readonly createdAt: DateTime.Utc;
    } | null = null;
    const makeRootShell = () => ({
      ...liveThreadShell(threadId),
      projectId: ProjectId.make("project:club"),
      activeRunId: completedRun ? null : runId,
      latestRunId: runId,
      pendingRuntimeRequest: pendingApproval,
      club: { kind: "task" as const, agentId, hubRoomId: roomId },
    });
    const threadsLayer = makeMockThreadsLayer({
      streamDomainEvents: Stream.unwrap(
        PubSub.subscribe(domainEvents).pipe(
          Effect.tap(() => Deferred.succeed(domainSubscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
      getThreadShell: () => Effect.succeed(makeRootShell()),
      getShellSnapshot: () =>
        Effect.succeed({
          ...emptyShellSnapshot,
          threads: [makeRootShell()],
        } as never),
      getThreadEventSequence: () => Effect.succeed(1),
      markClubHubOwnerInput: () => Effect.void,
      clubHubTaskFinish: () => Effect.undefined,
      clearClubHubTaskFinish: () => Effect.void,
      sendToThread: () =>
        Effect.succeed({
          run: runningRun,
          message: { id: runningRun.userMessageId },
        } as never),
      getThreadRecords: (_tid, fields, filter) =>
        Effect.succeed({
          runs:
            (fields as ReadonlyArray<string>).includes("runs") &&
            !completedRun &&
            (!filter?.runStatuses || filter.runStatuses.includes("running"))
              ? [runningRun]
              : [],
          messages: [],
          plans: [],
          turnItems: (fields as ReadonlyArray<string>).includes("turnItems")
            ? filter?.turnItemTypes?.includes("subagent")
              ? activeSubIds.map((id) => makeSub(id, "running"))
              : completedRun
                ? [finalReplyItem]
                : []
            : [],
        } as never),
      streamStoredEventsFrom: () =>
        Stream.unwrap(
          PubSub.subscribe(runEvents).pipe(
            Effect.tap(() => {
              runEventSubscribers += 1;
              if (runEventSubscribers >= 2) {
                Deferred.doneUnsafe(subscribed, Effect.void);
              }
              return Effect.void;
            }),
            Effect.map(Stream.fromSubscription),
          ),
        ) as never,
    });

    yield* Effect.gen(function* () {
      const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
      yield* Deferred.await(initialSubagentDelta);
      yield* Deferred.await(subscribed);
      yield* Deferred.await(domainSubscribed);

      activeSubIds = ["item-sub-seed", "item-sub-2"];
      yield* PubSub.publish(runEvents, {
        sequence: 2,
        event: {
          id: EventId.make("ev-sub-2-start"),
          threadId,
          occurredAt: now,
          type: "turn-item.updated",
          payload: makeSub("item-sub-2", "running"),
        },
      });
      yield* Deferred.await(twoSubagentsDelta);

      // 两个子 Agent 运行中触发权限审批 -> 审批通过后必须恢复「2 个子 Agent 工作中…」，不能回落为「运行中…」。
      pendingApproval = {
        id: RuntimeRequestId.make("req-multi-sub-1"),
        kind: "command",
        createdAt: now,
      };
      yield* PubSub.publish(
        domainEvents,
        makeRuntimeRequestEvent(threadId, "req-multi-sub-1", "command"),
      );
      yield* Deferred.await(approvalWaitingDelta);

      pendingApproval = null;
      yield* PubSub.publish(
        domainEvents,
        makeRuntimeRequestEvent(threadId, "req-multi-sub-1", "command", {
          eventId: "ev-multi-sub-approval-resolved",
          status: "resolved",
        }),
      );
      yield* Deferred.await(approvalResumedTwoSubagentsDelta);

      activeSubIds = ["item-sub-seed"];
      yield* PubSub.publish(runEvents, {
        sequence: 3,
        event: {
          id: EventId.make("ev-sub-2-done"),
          threadId,
          occurredAt: now,
          type: "turn-item.updated",
          payload: makeSub("item-sub-2", "completed"),
        },
      });
      yield* Deferred.await(backToOneDelta);

      activeSubIds = [];
      yield* PubSub.publish(runEvents, {
        sequence: 4,
        event: {
          id: EventId.make("ev-sub-seed-done"),
          threadId,
          occurredAt: now,
          type: "turn-item.updated",
          payload: makeSub("item-sub-seed", "completed"),
        },
      });
      yield* Deferred.await(backToRunningDelta);

      completedRun = true;
      yield* PubSub.publish(runEvents, {
        sequence: 5,
        event: makeRunUpdatedEvent(threadId, runId, "completed", {
          occurredAt: now,
          providerInstanceId: ProviderInstanceId.make("codex"),
          rootNodeId: NodeId.make("node-multi-sub"),
        }),
      });
      yield* Deferred.await(committed);
      yield* Fiber.interrupt(bridge);
    }).pipe(
      Effect.provide(
        makeBridgeDeps(
          threadsLayer,
          "multi-sub-node",
          "多子代理验收节点",
          makeAgentSettingsLayer(agentId, "多子代理 Agent"),
        ),
      ),
    );

    expect(deltas.map((frame) => frame.status).filter(Boolean)).toEqual([
      "子 Agent 工作中…",
      "2 个子 Agent 工作中…",
      "等待 Owner 处理权限请求…",
      "2 个子 Agent 工作中…",
      "子 Agent 工作中…",
      "运行中…",
    ]);
  }),
);

it.live(
  "主线程等待后台子代理期间（activeRunId=null，含 waiting+queued 并存），对外持续展示子代理态、不误打排队轮次并完整闭环审批与僵尸流清理",
  () =>
    Effect.gen(function* () {
      const agentId = "bg-sub-agent";
      const roomId = "bg-sub-room";
      const rootThread = ThreadId.make(`club-hub:${roomId}:${agentId}`);
      const subagentThread = ThreadId.make("subagent-bg-1");
      const waitingRunId = RunId.make("run-main-bg");
      const queuedRunId = RunId.make("run-queued-2");
      const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const subscribed = Deferred.makeUnsafe<void>();
      const initialSubagentVisible = Deferred.makeUnsafe<void>();
      const approvalWaiting = Deferred.makeUnsafe<void>();
      const approvalResumed = Deferred.makeUnsafe<void>();
      const secondApprovalWaiting = Deferred.makeUnsafe<void>();
      const zombieCleared = Deferred.makeUnsafe<void>();
      const deltas: Array<Extract<HubNodeFrame, { type: "stream.delta" }>> = [];

      let hasBgSubagent = true;
      let subagentPendingReq: {
        readonly id: RuntimeRequestId;
        readonly kind: "command";
        readonly createdAt: DateTime.Utc;
      } | null = null;

      const waitingRunRecord = {
        ...makeRunPayload(rootThread, waitingRunId, "running", {
          userMessageId: "club-hub-msg:1",
        }),
        status: "waiting" as const,
        rootNodeId: NodeId.make("node-main-bg"),
      };
      const queuedRunRecord = {
        ...waitingRunRecord,
        id: queuedRunId,
        ordinal: 2,
        userMessageId: MessageId.make("club-hub-msg:2"),
        status: "queued" as const,
        startedAt: null,
        rootNodeId: NodeId.make("node-queued-2"),
      };

      const makeRootShell = () => ({
        ...liveThreadShell(rootThread),
        activeRunId: null,
        activityRunStatus: hasBgSubagent ? ("waiting" as const) : null,
        // latestRunId 指向第 2 条排队轮次，验证 waiting+queued 并存时审批与后台态不会误打到排队轮次。
        latestRunId: queuedRunId,
        pendingBackgroundTasks: hasBgSubagent
          ? [{ kind: "subagent" as const, taskId: "sub-task-1", childThreadId: subagentThread }]
          : [],
        club: { kind: "task" as const, agentId, hubRoomId: roomId },
      });
      const makeSubShell = () => ({
        ...liveThreadShell(subagentThread),
        lineage: {
          parentThreadId: rootThread,
          rootThreadId: rootThread,
          relationshipToParent: "subagent" as const,
          sideChat: false,
        },
        pendingRuntimeRequest: subagentPendingReq,
      });

      const hub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            return;
          }
          if (frame.type !== "stream.delta" || frame.roomId !== roomId) return;
          deltas.push(frame);
          if (
            frame.status === "子 Agent 工作中…" &&
            !Deferred.isDoneUnsafe(initialSubagentVisible)
          ) {
            Deferred.doneUnsafe(initialSubagentVisible, Effect.void);
          } else if (
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(approvalWaiting)
          ) {
            Deferred.doneUnsafe(approvalWaiting, Effect.void);
          } else if (
            frame.status === "子 Agent 工作中…" &&
            Deferred.isDoneUnsafe(approvalWaiting) &&
            !Deferred.isDoneUnsafe(approvalResumed)
          ) {
            Deferred.doneUnsafe(approvalResumed, Effect.void);
          } else if (
            frame.status === "等待 Owner 处理权限请求…" &&
            Deferred.isDoneUnsafe(approvalResumed) &&
            !Deferred.isDoneUnsafe(secondApprovalWaiting)
          ) {
            Deferred.doneUnsafe(secondApprovalWaiting, Effect.void);
          } else if (frame.done === true && Deferred.isDoneUnsafe(secondApprovalWaiting)) {
            Deferred.doneUnsafe(zombieCleared, Effect.void);
          }
        },
      });
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.unwrap(
          PubSub.subscribe(events).pipe(
            Effect.tap(() => Deferred.succeed(subscribed, undefined)),
            Effect.map(Stream.fromSubscription),
          ),
        ),
        getThreadShell: (tid) =>
          Effect.succeed(tid === subagentThread ? makeSubShell() : makeRootShell()),
        getShellSnapshot: () =>
          Effect.succeed({
            ...emptyShellSnapshot,
            threads: [makeRootShell(), makeSubShell()],
          } as never),
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: (_tid, _kinds, filter) => {
          const allRuns = hasBgSubagent ? [waitingRunRecord, queuedRunRecord] : [];
          const runStatuses = (
            filter as { readonly runStatuses?: ReadonlyArray<string> } | undefined
          )?.runStatuses;
          const runs = runStatuses
            ? allRuns.filter((run) => runStatuses.includes(run.status))
            : allRuns;
          return Effect.succeed({ runs, messages: [], turnItems: [] } as never);
        },
        streamStoredEventsFrom: () => Stream.never,
      });

      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
        yield* Deferred.await(subscribed);
        // 1. 仅凭 pendingBackgroundTasks（无 execute 预先建 progress），启动挂载即对外展示「子 Agent 工作中…」。
        yield* Deferred.await(initialSubagentVisible);

        // 2. 子代理在 activeRunId=null 且 latestRunId=queuedRunId 时请求权限 -> 必须命中 waiting 对应的 bg_ 流。
        subagentPendingReq = {
          id: RuntimeRequestId.make("req-bg-1"),
          kind: "command",
          createdAt: DEFAULT_NOW,
        };
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(subagentThread, "req-bg-1", "command"),
        );
        yield* Deferred.await(approvalWaiting);

        // 3. 审批通过且子代理仍在运行 -> 准确切回「子 Agent 工作中…」。
        subagentPendingReq = null;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(subagentThread, "req-bg-1", "command", {
            eventId: "ev:bg-1-resolved",
            status: "resolved",
          }),
        );
        yield* Deferred.await(approvalResumed);

        // 4. 再来一次审批后后台任务已清空再取消审批 -> 显式 done:true 清除旧流，无僵尸残留。
        subagentPendingReq = {
          id: RuntimeRequestId.make("req-bg-2"),
          kind: "command",
          createdAt: DEFAULT_NOW,
        };
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(subagentThread, "req-bg-2", "command", {
            eventId: "ev:bg-2-pending",
          }),
        );
        yield* Deferred.await(secondApprovalWaiting);
        hasBgSubagent = false;
        subagentPendingReq = null;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(subagentThread, "req-bg-2", "command", {
            eventId: "ev:bg-2-cancelled",
            status: "cancelled",
          }),
        );
        yield* Deferred.await(zombieCleared);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "bg-sub-node",
            "后台子代理验收节点",
            makeAgentSettingsLayer(agentId, "后台子代理 Agent"),
          ),
        ),
      );
      const waitingHubId = NodeCrypto.createHash("sha256").update(waitingRunId).digest("hex");
      const expectedWaitingBgId = `bg_${waitingHubId}`;
      const queuedHubId = NodeCrypto.createHash("sha256").update(queuedRunId).digest("hex");
      expect(deltas.every((frame) => !frame.runId.includes(queuedHubId))).toBe(true);
      // 交接给 bg_ 后台流时会先显式收掉同轮常规流，避免旧常规流遮挡后续审批状态。
      expect(deltas[0]).toMatchObject({ runId: waitingHubId, done: true });
      expect(
        deltas
          .filter((frame) => frame.status !== undefined)
          .every((frame) => frame.runId === expectedWaitingBgId),
      ).toBe(true);
      expect(deltas.some((frame) => frame.status === "子 Agent 工作中…")).toBe(true);
      expect(deltas.some((frame) => frame.status === "等待 Owner 处理权限请求…")).toBe(true);
      expect(deltas.at(-1)).toMatchObject({ runId: expectedWaitingBgId, done: true });
    }),
);

it.live(
  "桥接启动重连时若线程已有未决权限审批，立即恢复等待态且不被运行中覆盖，解决后切回运行中",
  () =>
    Effect.gen(function* () {
      const agentId = "reconnect-approval-agent";
      const roomId = "reconnect-approval-room";
      const rootThread = ThreadId.make(`club-hub:${roomId}:${agentId}`);
      const runId = RunId.make("run-reconnect-1");
      const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const subscribed = Deferred.makeUnsafe<void>();
      const recoveredWaiting = Deferred.makeUnsafe<void>();
      const resumedRunning = Deferred.makeUnsafe<void>();
      const deltas: Array<Extract<HubNodeFrame, { type: "stream.delta" }>> = [];
      let pendingReq: {
        readonly id: RuntimeRequestId;
        readonly kind: "command";
        readonly createdAt: DateTime.Utc;
      } | null = {
        id: RuntimeRequestId.make("req-reconnect-1"),
        kind: "command",
        createdAt: DEFAULT_NOW,
      };

      const makeRootShell = () => ({
        ...liveThreadShell(rootThread),
        activeRunId: runId,
        latestRunId: runId,
        pendingRuntimeRequest: pendingReq,
        club: { kind: "task" as const, agentId, hubRoomId: roomId },
      });
      const activeRunRecord = {
        ...makeRunPayload(rootThread, runId, "running", {
          userMessageId: "club-hub-msg:reconnect",
        }),
        rootNodeId: NodeId.make("node-reconnect-1"),
      };

      const hub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            return;
          }
          if (frame.type !== "stream.delta" || frame.roomId !== roomId) return;
          deltas.push(frame);
          if (
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(recoveredWaiting)
          ) {
            Deferred.doneUnsafe(recoveredWaiting, Effect.void);
          } else if (frame.status === "运行中…" && Deferred.isDoneUnsafe(recoveredWaiting)) {
            Deferred.doneUnsafe(resumedRunning, Effect.void);
          }
        },
      });
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.unwrap(
          PubSub.subscribe(events).pipe(
            Effect.tap(() => Deferred.succeed(subscribed, undefined)),
            Effect.map(Stream.fromSubscription),
          ),
        ),
        getThreadShell: () => Effect.succeed(makeRootShell()),
        getShellSnapshot: () =>
          Effect.succeed({ ...emptyShellSnapshot, threads: [makeRootShell()] } as never),
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: () =>
          Effect.succeed({ runs: [activeRunRecord], messages: [], turnItems: [] } as never),
        streamStoredEventsFrom: () => Stream.never,
      });

      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
        yield* Deferred.await(subscribed);
        yield* Deferred.await(recoveredWaiting);
        pendingReq = null;
        yield* PubSub.publish(
          events,
          makeRuntimeRequestEvent(rootThread, "req-reconnect-1", "command", {
            eventId: "ev:reconnect-resolved",
            status: "resolved",
          }),
        );
        yield* Deferred.await(resumedRunning);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "reconnect-approval-node",
            "重连审批恢复节点",
            makeAgentSettingsLayer(agentId, "重连恢复 Agent"),
          ),
        ),
      );
      expect(deltas.map((frame) => frame.status).filter(Boolean)).toEqual([
        "等待 Owner 处理权限请求…",
        "运行中…",
      ]);
    }),
);

it.live(
  "子代理先请求审批、主线程随后切入 waiting 时，交接给 bg_ 流必须保留并迁移待审批状态，绝不覆盖为工作中",
  () =>
    Effect.gen(function* () {
      const agentId = "handoff-approval-agent";
      const roomId = "handoff-approval-room";
      const rootThread = ThreadId.make(`club-hub:${roomId}:${agentId}`);
      const subagentThread = ThreadId.make("subagent-handoff-1");
      const runId = RunId.make("run-handoff-1");
      const runHubId = NodeCrypto.createHash("sha256").update(runId).digest("hex");
      const expectedBgId = `bg_${runHubId}`;
      const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const storedEvents = yield* PubSub.unbounded<{
        readonly sequence: number;
        readonly event: OrchestrationV2DomainEvent;
      }>();
      const domainSubscribed = Deferred.makeUnsafe<void>();
      const storedSubscribed = Deferred.makeUnsafe<void>();
      const approvalOnMain = Deferred.makeUnsafe<void>();
      const approvalMigratedToBg = Deferred.makeUnsafe<void>();
      const approvalResumedOnBg = Deferred.makeUnsafe<void>();
      const deltas: Array<Extract<HubNodeFrame, { type: "stream.delta" }>> = [];

      let runStatus: "running" | "waiting" = "running";
      let hasBgSubagent = false;
      let subagentPendingReq: {
        readonly id: RuntimeRequestId;
        readonly kind: "command";
        readonly createdAt: DateTime.Utc;
      } | null = null;

      const makeRootShell = () => ({
        ...liveThreadShell(rootThread),
        activeRunId: runStatus === "running" ? runId : null,
        activityRunStatus: runStatus === "waiting" ? ("waiting" as const) : null,
        latestRunId: runId,
        pendingBackgroundTasks: hasBgSubagent
          ? [{ kind: "subagent" as const, taskId: "sub-handoff-1", childThreadId: subagentThread }]
          : [],
        club: { kind: "task" as const, agentId, hubRoomId: roomId },
      });
      const makeSubShell = () => ({
        ...liveThreadShell(subagentThread),
        lineage: {
          parentThreadId: rootThread,
          rootThreadId: rootThread,
          relationshipToParent: "subagent" as const,
          sideChat: false,
        },
        pendingRuntimeRequest: subagentPendingReq,
      });
      const makeRunRecord = () => ({
        ...makeRunPayload(rootThread, runId, runStatus === "running" ? "running" : "completed", {
          userMessageId: "club-hub-msg:handoff",
        }),
        status: runStatus,
        completedAt: null,
        rootNodeId: NodeId.make("node-handoff-1"),
      });

      const hub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            return;
          }
          if (frame.type !== "stream.delta" || frame.roomId !== roomId) return;
          deltas.push(frame);
          if (
            frame.runId === runHubId &&
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(approvalOnMain)
          ) {
            Deferred.doneUnsafe(approvalOnMain, Effect.void);
          } else if (
            frame.runId === expectedBgId &&
            frame.status === "等待 Owner 处理权限请求…" &&
            Deferred.isDoneUnsafe(approvalOnMain) &&
            !Deferred.isDoneUnsafe(approvalMigratedToBg)
          ) {
            Deferred.doneUnsafe(approvalMigratedToBg, Effect.void);
          } else if (
            frame.runId === expectedBgId &&
            frame.status === "子 Agent 工作中…" &&
            Deferred.isDoneUnsafe(approvalMigratedToBg)
          ) {
            Deferred.doneUnsafe(approvalResumedOnBg, Effect.void);
          }
        },
      });
      const threadsLayer = makeMockThreadsLayer({
        streamDomainEvents: Stream.unwrap(
          PubSub.subscribe(domainEvents).pipe(
            Effect.tap(() => Deferred.succeed(domainSubscribed, undefined)),
            Effect.map(Stream.fromSubscription),
          ),
        ),
        getThreadShell: (tid) =>
          Effect.succeed(tid === subagentThread ? makeSubShell() : makeRootShell()),
        getShellSnapshot: () =>
          Effect.succeed({
            ...emptyShellSnapshot,
            threads: [makeRootShell(), makeSubShell()],
          } as never),
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: (_tid, _kinds, filter) => {
          const currentRun = makeRunRecord();
          const runStatuses = (
            filter as { readonly runStatuses?: ReadonlyArray<string> } | undefined
          )?.runStatuses;
          const runs = !runStatuses || runStatuses.includes(currentRun.status) ? [currentRun] : [];
          return Effect.succeed({ runs, messages: [], turnItems: [] } as never);
        },
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            PubSub.subscribe(storedEvents).pipe(
              Effect.tap(() => Deferred.succeed(storedSubscribed, undefined)),
              Effect.map(Stream.fromSubscription),
            ),
          ) as never,
      });

      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
        yield* Deferred.await(domainSubscribed);
        yield* Deferred.await(storedSubscribed);

        // 1. 子代理在主轮次仍 running 时先发起审批 -> 常规流切为「等待 Owner 处理权限请求…」。
        subagentPendingReq = {
          id: RuntimeRequestId.make("req-handoff-1"),
          kind: "command",
          createdAt: DEFAULT_NOW,
        };
        yield* PubSub.publish(
          domainEvents,
          makeRuntimeRequestEvent(subagentThread, "req-handoff-1", "command"),
        );
        yield* Deferred.await(approvalOnMain);

        // 2. 主轮次随后切入 waiting 交接给 bg_ 流 -> 清旧流的同时迁移「等待 Owner 处理权限请求…」到 bg_ 流。
        hasBgSubagent = true;
        runStatus = "waiting";
        yield* PubSub.publish(storedEvents, {
          sequence: 1,
          event: {
            ...makeRunUpdatedEvent(rootThread, runId, "completed", {
              occurredAt: DEFAULT_NOW,
              providerInstanceId: ProviderInstanceId.make("codex"),
              rootNodeId: NodeId.make("node-handoff-1"),
            }),
            payload: makeRunRecord(),
          } as unknown as OrchestrationV2DomainEvent,
        });
        yield* Deferred.await(approvalMigratedToBg);

        // 3. 审批通过后 -> bg_ 流才切回「子 Agent 工作中…」。
        subagentPendingReq = null;
        yield* PubSub.publish(
          domainEvents,
          makeRuntimeRequestEvent(subagentThread, "req-handoff-1", "command", {
            eventId: "ev:handoff-resolved",
            status: "resolved",
          }),
        );
        yield* Deferred.await(approvalResumedOnBg);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "handoff-approval-node",
            "先审批后waiting验收节点",
            makeAgentSettingsLayer(agentId, "交接审批 Agent"),
          ),
        ),
      );

      // 交接过程中绝不允许在审批未解决时发「子 Agent 工作中…」。
      const approvalResolvedIdx = deltas.findIndex(
        (frame) => frame.runId === expectedBgId && frame.status === "子 Agent 工作中…",
      );
      const migratedIdx = deltas.findIndex(
        (frame) => frame.runId === expectedBgId && frame.status === "等待 Owner 处理权限请求…",
      );
      expect(migratedIdx).toBeGreaterThan(-1);
      expect(approvalResolvedIdx).toBeGreaterThan(migratedIdx);
      expect(deltas.some((frame) => frame.runId === runHubId && frame.done === true)).toBe(true);
    }),
);

it.live(
  "断线期间本地解决审批后重连不遗留静音抑制，且父轮次 completed 但后台子代理仍待审批时 bg_ 流保持等待审批",
  () =>
    Effect.gen(function* () {
      const agentId = "reconnect-clean-agent";
      const roomId = "reconnect-clean-room";
      const rootThread = ThreadId.make(`club-hub:${roomId}:${agentId}`);
      const subagentThread = ThreadId.make("subagent-completed-parent-1");
      const run1 = RunId.make("run-reconnect-clean-1");
      const run2 = RunId.make("run-reconnect-clean-2");
      const run2HubId = NodeCrypto.createHash("sha256").update(run2).digest("hex");
      const expectedRun2BgId = `bg_${run2HubId}`;
      const storedEvents = yield* PubSub.unbounded<{
        readonly sequence: number;
        readonly event: OrchestrationV2DomainEvent;
      }>();
      const firstWaitingSeen = Deferred.makeUnsafe<void>();
      const secondRunRunningSeen = Deferred.makeUnsafe<void>();
      const secondRunBgApprovalSeen = Deferred.makeUnsafe<void>();
      const storedSubscribed = Deferred.makeUnsafe<void>();
      const deltas: Array<Extract<HubNodeFrame, { type: "stream.delta" }>> = [];

      let phase: "first_pending" | "second_running" | "second_completed_with_sub_approval" =
        "first_pending";
      let connections = 0;
      let secondPhaseSubscribers = 0;

      const makeRootShell = () => ({
        ...liveThreadShell(rootThread),
        activeRunId: phase === "first_pending" ? run1 : phase === "second_running" ? run2 : null,
        latestRunId: phase === "first_pending" ? run1 : run2,
        pendingRuntimeRequest:
          phase === "first_pending"
            ? {
                id: RuntimeRequestId.make("req-offline-1"),
                kind: "command" as const,
                createdAt: DEFAULT_NOW,
              }
            : null,
        pendingBackgroundTasks:
          phase === "second_completed_with_sub_approval"
            ? [
                {
                  kind: "subagent" as const,
                  taskId: "sub-completed-parent-1",
                  childThreadId: subagentThread,
                },
              ]
            : [],
        club: { kind: "task" as const, agentId, hubRoomId: roomId },
      });
      const makeSubShell = () => ({
        ...liveThreadShell(subagentThread),
        lineage: {
          parentThreadId: rootThread,
          rootThreadId: rootThread,
          relationshipToParent: "subagent" as const,
          sideChat: false,
        },
        pendingRuntimeRequest:
          phase === "second_completed_with_sub_approval"
            ? {
                id: RuntimeRequestId.make("req-sub-completed-parent-1"),
                kind: "command" as const,
                createdAt: DEFAULT_NOW,
              }
            : null,
      });

      const hub = yield* acquireMockNodeHub({
        onFrame: (frame, ws) => {
          if (frame.type === "node.register") {
            connections += 1;
            ws.send(JSON.stringify({ type: "node.registered", commitAck: true }));
            return;
          }
          if (frame.type === "msg.commit" && frame.roomId === roomId) {
            ws.send(
              JSON.stringify({
                type: "msg.ack",
                roomId: frame.roomId,
                agentId: frame.agentId,
                clientMsgId: frame.clientMsgId,
              }),
            );
            return;
          }
          if (frame.type !== "stream.delta" || frame.roomId !== roomId) return;
          deltas.push(frame);
          if (
            phase === "first_pending" &&
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(firstWaitingSeen)
          ) {
            // 模拟网络断开，且断线期间本地解决旧审批并进入新轮次 run2。
            phase = "second_running";
            secondPhaseSubscribers = 0;
            Deferred.doneUnsafe(firstWaitingSeen, Effect.void);
            ws.close(1012, "restart");
          } else if (
            connections >= 2 &&
            frame.runId === run2HubId &&
            frame.status === "运行中…" &&
            !Deferred.isDoneUnsafe(secondRunRunningSeen)
          ) {
            Deferred.doneUnsafe(secondRunRunningSeen, Effect.void);
          } else if (
            frame.runId === expectedRun2BgId &&
            frame.status === "等待 Owner 处理权限请求…" &&
            !Deferred.isDoneUnsafe(secondRunBgApprovalSeen)
          ) {
            Deferred.doneUnsafe(secondRunBgApprovalSeen, Effect.void);
          }
        },
      });
      const run2ReplyItem = makeTurnItem(
        rootThread,
        {
          id: TurnItemId.make("item-run2-reply"),
          runId: run2,
          nodeId: NodeId.make("node-r2"),
          status: "completed",
          completedAt: DEFAULT_NOW,
          type: "assistant_message",
          phase: "final_answer",
          messageId: MessageId.make("msg-run2-reply"),
          text: "已派发子代理处理中",
          streaming: false,
        },
        DEFAULT_NOW,
      );
      const run2TriggerMsg = {
        id: MessageId.make("owner-msg-r2"),
        threadId: rootThread,
        role: "user" as const,
        createdBy: "user" as const,
        text: "继续排查",
        createdAt: DEFAULT_NOW,
        updatedAt: DEFAULT_NOW,
      };
      const threadsLayer = makeMockThreadsLayer({
        getThreadShell: (tid) =>
          Effect.succeed(tid === subagentThread ? makeSubShell() : makeRootShell()),
        getShellSnapshot: () =>
          Effect.succeed({
            ...emptyShellSnapshot,
            threads: [makeRootShell(), makeSubShell()],
          } as never),
        getThreadEventSequence: () => Effect.succeed(0),
        clubHubTaskFinish: () => Effect.undefined,
        clearClubHubTaskFinish: () => Effect.void,
        getThreadRecords: (_tid, _kinds, filter) => {
          const currentRun =
            phase === "first_pending"
              ? makeRunPayload(rootThread, run1, "running", { userMessageId: "owner-msg-r1" })
              : phase === "second_running"
                ? makeRunPayload(rootThread, run2, "running", { userMessageId: "owner-msg-r2" })
                : makeRunPayload(rootThread, run2, "completed", {
                    userMessageId: "owner-msg-r2",
                  });
          const runStatuses = (
            filter as { readonly runStatuses?: ReadonlyArray<string> } | undefined
          )?.runStatuses;
          const runs = !runStatuses || runStatuses.includes(currentRun.status) ? [currentRun] : [];
          const turnItems = phase === "second_completed_with_sub_approval" ? [run2ReplyItem] : [];
          return Effect.succeed({
            runs,
            messages: [run2TriggerMsg],
            plans: [],
            turnItems,
          } as never);
        },
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            PubSub.subscribe(storedEvents).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (connections >= 2 && phase === "second_running") {
                    secondPhaseSubscribers += 1;
                    if (secondPhaseSubscribers >= 2) {
                      Deferred.doneUnsafe(storedSubscribed, Effect.void);
                    }
                  }
                }),
              ),
              Effect.map(Stream.fromSubscription),
            ),
          ) as never,
      });

      yield* Effect.gen(function* () {
        const bridge = yield* ClubHubBridge.start(mockBridgeOptions(hub.port));
        yield* Deferred.await(firstWaitingSeen);
        yield* Deferred.await(secondRunRunningSeen);
        yield* Deferred.await(storedSubscribed);

        // 父轮次 run2 直接 completed，但后台子代理已卡审批 -> publishReply 清 run2 后，settleProgress 交接 bg_ 仍须展示等待审批。
        phase = "second_completed_with_sub_approval";
        yield* PubSub.publish(storedEvents, {
          sequence: 1,
          event: makeRunUpdatedEvent(rootThread, run2, "completed", {
            occurredAt: DEFAULT_NOW,
            providerInstanceId: ProviderInstanceId.make("codex"),
            rootNodeId: NodeId.make("node-r2"),
          }),
        });
        yield* Deferred.await(secondRunBgApprovalSeen);
        yield* Fiber.interrupt(bridge);
      }).pipe(
        Effect.provide(
          makeBridgeDeps(
            threadsLayer,
            "reconnect-clean-node",
            "重连清理验收节点",
            makeAgentSettingsLayer(agentId, "重连清理 Agent"),
          ),
        ),
      );

      expect(connections).toBeGreaterThanOrEqual(2);
      expect(deltas.some((frame) => frame.runId === run2HubId && frame.status === "运行中…")).toBe(
        true,
      );
      expect(
        deltas.some(
          (frame) =>
            frame.runId === expectedRun2BgId && frame.status === "等待 Owner 处理权限请求…",
        ),
      ).toBe(true);
      expect(
        deltas.some(
          (frame) => frame.runId === expectedRun2BgId && frame.status === "子 Agent 工作中…",
        ),
      ).toBe(false);
    }),
);
