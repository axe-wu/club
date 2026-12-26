import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ClubConfirmRequests from "./ClubConfirmRequests.ts";
import * as ClubLearnRequests from "./ClubLearnRequests.ts";
import * as ClubMemories from "./ClubMemories.ts";
import * as ClubOutreach from "./outreach/ClubOutreach.ts";
import * as ClubTaskTracking from "./ClubTaskTracking.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ClubHandlers from "../mcp/toolkits/club/handlers.ts";
import { ClubToolkit } from "../mcp/toolkits/club/tools.ts";
import { OrchestratorThreadAlreadyExistsError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as Desktop from "../preview/DesktopBrowserChannel.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import {
  openClubDirectMessage,
  syncClubDirectMessageProject,
  syncClubDirectMessageTitle,
} from "./ClubDirectMessages.ts";

const agentId = "current-agent";
const threadId = ThreadId.make(agentId);
const previousId = ThreadId.make("previous-agent-dm");
const projectId = ProjectId.make("project:agent");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "model" };
const agent = { name: "管家", description: "", defaultProjectId: projectId, modelSelection };
const settings = Settings.layerTest({
  clubAgents: { [agentId]: agent },
  projectSettingsOverrides: { [projectId]: { defaultRuntimeMode: "approval-required" } },
});
const project = {
  id: projectId,
  title: "Agent 项目",
  workspaceRoot: "/test/agent",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};
const dm = (id: ThreadId): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id),
  title: "管家",
  projectId,
  club: { kind: "dm", agentId },
});

it.effect.each([
  { concurrent: false, scratch: false },
  { concurrent: true, scratch: false },
  { concurrent: false, scratch: true },
])("初次打开或与同时的创建复用同一条私聊 %j", ({ concurrent, scratch }) => {
  let saved: OrchestrationV2ThreadShell | null = null;
  let writes = 0;
  const services = Layer.mergeAll(
    scratch
      ? Settings.layerTest({ clubAgents: { [agentId]: { ...agent, defaultProjectId: null } } })
      : settings,
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      ensureScratchProject: scratch ? Effect.succeed({ projectId }) : Effect.die("已绑定项目"),
    }),
    NodeCrypto.layer,
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome(project),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.sync(() => saved),
      getShellSnapshot: () =>
        Effect.succeed({ schemaVersion: 1, snapshotSequence: 0, threads: [], archivedThreads: [] }),
      dispatch: (command) =>
        Effect.suspend(() => {
          writes++;
          expect(command).toMatchObject({
            type: "thread.create",
            threadId,
            projectId,
            modelSelection,
            runtimeMode: "full-access",
            club: { kind: "dm", agentId },
          });
          saved = dm(threadId);
          return concurrent
            ? Effect.fail(
                new OrchestratorThreadAlreadyExistsError({
                  commandId: command.commandId,
                  threadId,
                }),
              )
            : Effect.succeed({ sequence: 1, storedEvents: [] });
        }),
    }),
  );
  return Effect.gen(function* () {
    expect(yield* openClubDirectMessage(agentId)).toEqual({
      threadId,
      title: "管家",
      created: !concurrent,
    });
    expect(yield* openClubDirectMessage(agentId)).toEqual({
      threadId,
      title: "管家",
      created: false,
    });
    expect(writes).toBe(1);
  }).pipe(Effect.provide(services));
});

it.effect("复用历史私聊并拒绝把同 ID 的普通会话作为目标私聊", () =>
  Effect.gen(function* () {
    expect(yield* openClubDirectMessage(agentId)).toEqual({
      threadId: previousId,
      title: "管家",
      created: false,
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        settings,
        NodeCrypto.layer,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [dm(previousId)],
              archivedThreads: [],
            }),
        }),
      ),
    ),
  ),
);

it.effect("MCP 打开其他 Agent 私聊须获桌面授权，未授权结果不透露目标", () =>
  Effect.gen(function* () {
    const sourceId = ThreadId.make("agent-requesting-dm");
    const remote = "different-owner-agent";
    const unknown = "unknown-agent";
    const source = {
      ...liveThreadShell(sourceId),
      club: { kind: "dm", agentId: sourceId },
    } as const;
    const checked: Array<string> = [];
    const server = McpHttpServer.layerMcpTransport(
      Layer.merge(
        McpHttpServer.layerToolSearch,
        McpHttpServer.toolkitRegistration(ClubToolkit, ClubHandlers.layer),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          Layer.mock(ClubLearnRequests.ClubLearnRequests)({}),
          Layer.mock(ClubMemories.ClubMemories)({
            ownerScope: () => undefined,
            bindHub: () => {},
            suspendHub: () => {},
            clearHub: () => {},
            hasNotebook: () => false,
            revokeNotebook: () => {},
          }),
          Layer.mock(ClubConfirmRequests.ClubConfirmRequests)({}),
          Layer.mock(ClubTaskTracking.ClubTaskTracking)({}),
          Layer.mock(ClubOutreach.ClubOutreach)({ bindHub: () => {}, clearHub: () => {} }),
          NodeCrypto.layer,
          Settings.layerTest({
            clubAgents: {
              [agentId]: agent,
              [sourceId]: { ...agent, name: "当前 Agent" },
              [remote]: { ...agent, name: "他人 Agent" },
            },
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(id === sourceId ? source : null),
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: [dm(previousId)],
                archivedThreads: [],
              }),
          }),
          Layer.mock(Desktop.DesktopBrowserChannel)({
            available: true,
            isShown: () => false,
            loadFailure: () => undefined,
            requestClubAction: (action) =>
              Effect.sync(() => {
                if (action.kind !== "open_dm") throw new Error("预期打开 Agent 私聊");
                expect(action.agentId).toBe(sourceId);
                checked.push(action.targetAgentId);
                return { status: action.targetAgentId === agentId ? "approved" : "unavailable" };
              }),
          }),
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === "club-dm-token"
                  ? {
                      environmentId: EnvironmentId.make("environment:dm"),
                      requestNamespace: "club-dm-test",
                      capabilities: new Set(["orchestration"] as const),
                      issuedAt: 1,
                      client: undefined,
                      thread: {
                        threadId: sourceId,
                        providerSessionId: "club-dm-test",
                        providerInstanceId: source.providerInstanceId,
                      },
                    }
                  : undefined,
              ),
          }),
        ),
      ),
    );
    yield* HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const httpClient = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: "Bearer club-dm-token",
    };
    const request = (method: string, params: object, sessionId?: string) =>
      httpClient.post("/mcp", {
        headers:
          sessionId === undefined
            ? headers
            : {
                ...headers,
                "mcp-session-id": sessionId,
                "mcp-protocol-version": "2025-06-18",
              },
        body: HttpBody.text(
          JSON.stringify({ jsonrpc: "2.0", id: sessionId === undefined ? 1 : 2, method, params }),
          "application/json",
        ),
      });
    const initialize = yield* request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "club-dm", version: "1" },
    });
    const sessionId = initialize.headers["mcp-session-id"];
    expect(sessionId).toBeDefined();
    const list = yield* request("tools/list", {}, sessionId).pipe(
      Effect.flatMap((response) => response.json),
    );
    expect(list).toMatchObject({
      result: {
        tools: expect.arrayContaining(
          Object.keys(ClubToolkit.tools)
            .filter((name) => name !== "club_message_agent")
            .map((name) =>
              expect.objectContaining({
                name,
                inputSchema: expect.objectContaining({ type: "object" }),
              }),
            ),
        ),
      },
    });
    expect(list).not.toMatchObject({
      result: {
        tools: expect.arrayContaining([expect.objectContaining({ name: "club_message_agent" })]),
      },
    });
    const profile = yield* request(
      "tools/call",
      { name: "club_agent_profile_read", arguments: {} },
      sessionId,
    ).pipe(Effect.flatMap((response) => response.json));
    expect(profile).toMatchObject({
      result: { structuredContent: { agentId: sourceId, name: "当前 Agent" } },
    });
    const call = (target: string) =>
      request(
        "tools/call",
        { name: "club_dm_open", arguments: { agentId: target } },
        sessionId,
      ).pipe(Effect.flatMap((response) => response.json));
    expect(yield* call(agentId)).toMatchObject({
      result: {
        structuredContent: {
          threadId: previousId,
          title: "管家",
          created: false,
        },
      },
    });
    const denied = yield* call(remote);
    expect(denied).toMatchObject({ result: { isError: true } });
    expect(yield* call(unknown)).toEqual(denied);
    expect(checked).toEqual([agentId, remote, unknown]);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "syncClubDirectMessageProject 与 openClubDirectMessage 同步落后私聊项目并在忙态安全跳过",
  () => {
    const nextProjectId = ProjectId.make("project:next");
    const nextProject = { ...project, id: nextProjectId, workspaceRoot: "/test/next" };
    const archivedDmId = ThreadId.make("archived-agent-dm");
    const archivedDm: OrchestrationV2ThreadShell = {
      ...dm(archivedDmId),
      archivedAt: "2026-01-02T00:00:00.000Z" as unknown as OrchestrationV2ThreadShell["archivedAt"],
    };
    let currentDm: OrchestrationV2ThreadShell = dm(threadId);
    let busy = false;
    const dispatched: Array<Record<string, unknown>> = [];
    const services = Layer.mergeAll(
      Settings.layerTest({
        clubAgents: { [agentId]: { ...agent, defaultProjectId: nextProjectId } },
      }),
      NodeCrypto.layer,
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) => Effect.succeedSome(id === nextProjectId ? nextProject : project),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.sync(() =>
            id === threadId ? currentDm : id === archivedDmId ? archivedDm : null,
          ),
        getShellSnapshot: () =>
          Effect.sync(() => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [currentDm],
            archivedThreads: [archivedDm],
          })),
        dispatch: (command) =>
          Effect.suspend(() => {
            dispatched.push(command as unknown as Record<string, unknown>);
            if (busy) {
              return Effect.fail(new Error("Thread still has work in progress.") as never);
            }
            if (command.type === "thread.club-dm.sync-project") {
              currentDm = {
                ...currentDm,
                projectId: command.projectId,
                branch: null,
                worktreePath: null,
              };
            }
            return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
          }),
      }),
    );

    return Effect.gen(function* () {
      // 忙态时跳过同步，不向上抛错，且不会触碰已归档的旧私聊。
      busy = true;
      expect(yield* syncClubDirectMessageProject(agentId)).toEqual({ synced: 0, skipped: 1 });
      expect(currentDm.projectId).toBe(projectId);
      expect(dispatched.some((cmd) => cmd.threadId === archivedDmId)).toBe(false);

      // 恢复空闲后打开已有私聊会自动对齐到新默认项目。
      busy = false;
      expect(yield* openClubDirectMessage(agentId)).toEqual({
        threadId,
        title: "管家",
        created: false,
      });
      expect(currentDm.projectId).toBe(nextProjectId);
      expect(dispatched.at(-1)).toMatchObject({
        type: "thread.club-dm.sync-project",
        threadId,
        projectId: nextProjectId,
      });
      expect(dispatched.some((cmd) => cmd.threadId === archivedDmId)).toBe(false);

      // 已对齐时不再重复派发同步命令。
      const countBefore = dispatched.length;
      expect(yield* syncClubDirectMessageProject(agentId)).toEqual({ synced: 0, skipped: 0 });
      expect(dispatched.length).toBe(countBefore);
    }).pipe(Effect.provide(services));
  },
);

it.effect(
  "syncClubDirectMessageTitle 与 openClubDirectMessage 将落后私聊标题对齐到最新 Agent 名称",
  () => {
    const archivedDmId = ThreadId.make("archived-renamed-dm");
    const archivedDm: OrchestrationV2ThreadShell = {
      ...dm(archivedDmId),
      title: "NewBot1",
      archivedAt: "2026-01-02T00:00:00.000Z" as unknown as OrchestrationV2ThreadShell["archivedAt"],
    };
    let currentDm: OrchestrationV2ThreadShell = { ...dm(threadId), title: "NewBot1" };
    const dispatched: Array<Record<string, unknown>> = [];
    const services = Layer.mergeAll(
      Settings.layerTest({
        clubAgents: { [agentId]: { ...agent, name: "Agent-Sky" } },
      }),
      NodeCrypto.layer,
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedSome(project),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.sync(() =>
            id === threadId ? currentDm : id === archivedDmId ? archivedDm : null,
          ),
        getShellSnapshot: () =>
          Effect.sync(() => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [currentDm],
            archivedThreads: [archivedDm],
          })),
        dispatch: (command) =>
          Effect.suspend(() => {
            dispatched.push(command as unknown as Record<string, unknown>);
            if (command.type === "thread.metadata.update" && command.title !== undefined) {
              currentDm = { ...currentDm, title: command.title };
            }
            return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
          }),
      }),
    );

    return Effect.gen(function* () {
      expect(yield* openClubDirectMessage(agentId)).toEqual({
        threadId,
        title: "Agent-Sky",
        created: false,
      });
      expect(currentDm.title).toBe("Agent-Sky");
      expect(dispatched).toEqual([
        expect.objectContaining({
          type: "thread.metadata.update",
          threadId,
          title: "Agent-Sky",
        }),
      ]);
      expect(dispatched.some((cmd) => cmd.threadId === archivedDmId)).toBe(false);

      // 已对齐时不再重复派发标题同步命令。
      expect(yield* syncClubDirectMessageTitle(agentId)).toEqual({ synced: 0, skipped: 0 });
      expect(dispatched).toHaveLength(1);
    }).pipe(Effect.provide(services));
  },
);
