import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type ClubToolHostAction,
  type ClubToolHostResult,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopBrowserChannel from "../../../preview/DesktopBrowserChannel.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("proj-local");

const makeThreadShell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    archivedAt: null,
    deletedAt: null,
    activeRunId: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    ...overrides,
  } as OrchestrationV2ThreadShell;
};

const makeScope = (
  threadId: string,
  options: {
    readonly client?: McpInvocationContext.McpClientCaller;
    readonly subagent?: boolean;
  } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV_ID,
  capabilities: new Set(["orchestration", "preview", "device"]),
  issuedAt: 0,
  requestNamespace: `ns:${threadId}`,
  thread: options.client
    ? undefined
    : {
        threadId: ThreadId.make(threadId),
        providerSessionId: `session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("claude-code"),
        ...(options.subagent ? { subagent: true } : {}),
      },
  client: options.client,
});

const makeHarness = (input: {
  readonly threads: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly desktopAvailable: boolean;
  readonly onAction?: (action: ClubToolHostAction) => ClubToolHostResult;
}) => {
  const actions: ClubToolHostAction[] = [];
  const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(input.threads[threadId] ?? null),
  });
  const layer = McpHttpServer.layerDesktopCaptureToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(threadLayer),
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-capture-mcp-" }),
        Layer.mock(DesktopBrowserChannel.DesktopBrowserChannel)({
          available: input.desktopAvailable,
          isShown: () => false,
          loadFailure: () => undefined,
          requestClubAction: (action) => {
            actions.push(action);
            return Effect.succeed(
              input.onAction?.(action) ?? ({ status: "unavailable" } satisfies ClubToolHostResult),
            );
          },
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  return { layer, actions };
};

const mockMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "test-agent", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-agent", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callDesktopCapture = (
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server.callTool({ name: "desktop_capture", arguments: args });
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mockMcpClient),
  );

describe("desktop_capture MCP toolkit", () => {
  it.effect("allows Owner local threads, DM, DM tasks, and Owner-delegated subagents", () => {
    const ownerThread = makeThreadShell("thread-owner");
    const ownerDm = makeThreadShell("thread-dm", {
      club: { kind: "dm", agentId: "agent-a" },
    });
    const ownerTask = makeThreadShell("thread-dm-task", {
      club: { kind: "task", agentId: "agent-a", sourceThreadId: ownerDm.id },
    });
    const ownerSubagent = makeThreadShell("thread-subagent", {
      lineage: {
        parentThreadId: ownerThread.id,
        relationshipToParent: "subagent",
        rootThreadId: ownerThread.id,
      },
    });
    const { layer, actions } = makeHarness({
      threads: {
        [ownerThread.id]: ownerThread,
        [ownerDm.id]: ownerDm,
        [ownerTask.id]: ownerTask,
        [ownerSubagent.id]: ownerSubagent,
      },
      desktopAvailable: true,
      onAction: (action) =>
        action.kind === "desktop_screen_list"
          ? {
              status: "desktop_screen_list",
              platform: "darwin",
              screens: [
                { displayId: "1", name: "Built-in", width: 1728, height: 1117, primary: true },
              ],
              windows: [
                {
                  windowId: 77,
                  sourceId: "window:77:0",
                  title: "Chrome",
                  appName: "Google Chrome",
                },
              ],
            }
          : {
              status: "desktop_screen_capture",
              path: `${action.kind === "desktop_screen_capture" ? action.outputDir : ""}/shot.png`,
              width: 1200,
              height: 800,
              sizeBytes: 2048,
              targetKind: "window",
              windowId: 77,
              title: "Chrome",
              appName: "Google Chrome",
            },
    });

    return Effect.gen(function* () {
      for (const [id, subagent] of [
        [ownerThread.id, false],
        [ownerDm.id, false],
        [ownerTask.id, false],
        [ownerSubagent.id, true],
      ] as const) {
        const result = yield* callDesktopCapture(makeScope(id, { subagent }), {
          action: "list_windows",
        });
        expect(result.isError).toBe(false);
      }

      const capture = yield* callDesktopCapture(makeScope(ownerThread.id), {
        action: "capture",
        appName: "Google Chrome",
      });
      expect(capture.isError).toBe(false);
      const text = capture.content[0]?.type === "text" ? capture.content[0].text : "";
      const payload = JSON.parse(text) as { action: string; path: string; windowId: number };
      expect(payload.action).toBe("capture");
      expect(payload.windowId).toBe(77);
      expect(payload.path).toContain("browser-artifacts");
      expect(actions.at(-1)?.kind).toBe("desktop_screen_capture");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "denies Hub rooms, Hub tasks, Outreach, Participant collaborators, linked threads, external clients, and subagents delegated from non-Owner threads",
    () => {
      const hubRoom = makeThreadShell("club-hub:room-1", {
        club: { kind: "room", agentId: "agent-a", hubRoomId: "room-1" },
      });
      const hubTask = makeThreadShell("thread-hub-task", {
        club: { kind: "task", agentId: "agent-a", hubRoomId: "room-1" },
      });
      const outreachTask = makeThreadShell("thread-outreach-task", {
        club: {
          kind: "task",
          agentId: "agent-a",
          outreach: { id: "out-1", targetUserId: "u-2", targetName: "Bob" },
        },
      });
      const outreachDirect = makeThreadShell("club-outreach:out-2");
      const participant = makeThreadShell("thread-participant", {
        club: {
          kind: "participant",
          agentId: "agent-b",
          sourceThreadId: ThreadId.make("thread-task"),
        } as OrchestrationV2ThreadShell["club"],
      });
      const linked = makeThreadShell("thread-linked", {
        linkOrigin: {
          sessionId: "link-1",
          label: "Remote Mac",
          access: "full-access",
        },
      });
      const archived = makeThreadShell("thread-archived", {
        archivedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const remoteDelegated = makeThreadShell("thread-remote-delegated", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-remote"),
          threadId: ThreadId.make("remote-parent"),
          title: "Remote Parent",
        },
      });
      const hubSubagent = makeThreadShell("thread-hub-subagent", {
        lineage: {
          parentThreadId: hubRoom.id,
          relationshipToParent: "subagent",
          rootThreadId: hubRoom.id,
        },
      });
      const outreachSubagent = makeThreadShell("thread-outreach-subagent", {
        lineage: {
          parentThreadId: outreachTask.id,
          relationshipToParent: "subagent",
          rootThreadId: outreachTask.id,
        },
      });

      const { layer, actions } = makeHarness({
        threads: {
          [hubRoom.id]: hubRoom,
          [hubTask.id]: hubTask,
          [outreachTask.id]: outreachTask,
          [outreachDirect.id]: outreachDirect,
          [participant.id]: participant,
          [linked.id]: linked,
          [archived.id]: archived,
          [remoteDelegated.id]: remoteDelegated,
          [hubSubagent.id]: hubSubagent,
          [outreachSubagent.id]: outreachSubagent,
        },
        desktopAvailable: true,
      });

      return Effect.gen(function* () {
        const deniedScopes = [
          makeScope(hubRoom.id),
          makeScope(hubTask.id),
          makeScope(outreachTask.id),
          makeScope(outreachDirect.id),
          makeScope(participant.id),
          makeScope(linked.id),
          makeScope(archived.id),
          makeScope(remoteDelegated.id),
          makeScope(hubSubagent.id, { subagent: true }),
          makeScope(outreachSubagent.id, { subagent: true }),
          makeScope("external", {
            client: { sessionId: "ext-1", label: "External CLI", access: "full-access" },
          }),
        ];

        for (const scope of deniedScopes) {
          if (scope.client !== undefined) {
            const exited = yield* Effect.exit(
              callDesktopCapture(scope, { action: "list_windows" }),
            );
            expect(Exit.isFailure(exited)).toBe(true);
          } else {
            const result = yield* callDesktopCapture(scope, { action: "list_windows" });
            expect(result.isError).toBe(true);
            const text = result.content[0]?.type === "text" ? result.content[0].text : "";
            expect(text).toContain("capability_denied");
          }

          const allowed = yield* McpToolAccess.isOwnerDesktopSession.pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
          expect(allowed).toBe(false);
        }
        expect(actions).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "degrades gracefully when no desktop host is connected (headless/remote server)",
    () => {
      const ownerThread = makeThreadShell("thread-owner");
      const { layer, actions } = makeHarness({
        threads: { [ownerThread.id]: ownerThread },
        desktopAvailable: false,
      });

      return Effect.gen(function* () {
        const result = yield* callDesktopCapture(makeScope(ownerThread.id), {
          action: "capture",
        });
        expect(result.isError).toBe(true);
        const text = result.content[0]?.type === "text" ? result.content[0].text : "";
        expect(text).toContain("headless or remote server");
        expect(actions).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "surfaces structured macOS Screen Recording permission errors instead of silent success",
    () => {
      const ownerThread = makeThreadShell("thread-owner");
      const { layer } = makeHarness({
        threads: { [ownerThread.id]: ownerThread },
        desktopAvailable: true,
        onAction: () => ({
          status: "desktop_screen_error",
          code: "screen_recording_permission_required",
          message: "Screen Recording permission is required for Club.app.",
          reauthorizationPrompted: true,
          requiresRestart: true,
        }),
      });

      return Effect.gen(function* () {
        const result = yield* callDesktopCapture(makeScope(ownerThread.id), {
          action: "capture",
          triggerReauthorize: true,
        });
        expect(result.isError).toBe(true);
        const text = result.content[0]?.type === "text" ? result.content[0].text : "";
        expect(text).toContain("screen_recording_permission_required");
        expect(text).toContain("reauthorizationPrompted");
        expect(text).toContain("requiresRestart");
      }).pipe(Effect.provide(layer));
    },
  );
});
