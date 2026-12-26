import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { DesktopHostCommand } from "@t3tools/contracts";
import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as NodeEvents from "node:events";
import { vi } from "vite-plus/test";

import * as ClubOwnerInput from "../club/ClubDesktopOwnerInput.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

interface MockPipeSocket extends NodeEvents.EventEmitter {
  destroyed: boolean;
  writable: boolean;
  write(chunk: Uint8Array | string): boolean;
  destroy(): this;
}

const mockNetState = vi.hoisted(() => {
  const state: {
    write: (socket: MockPipeSocket, chunk: Uint8Array | string) => boolean;
  } = {
    write: () => true,
  };
  return state;
});

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
vi.mock("node:net", async () => {
  const { EventEmitter: NodeEventEmitter } = await import("node:events");
  return {
    Socket: class extends NodeEventEmitter {
      destroyed = false;
      writable = true;

      write(chunk: Uint8Array | string): boolean {
        return mockNetState.write(this, chunk);
      }

      destroy(): this {
        this.destroyed = true;
        this.writable = false;
        this.emit("close");
        return this;
      }
    },
  };
});

const decodeCommand = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopHostCommand));
const decodeChunk = (chunk: Uint8Array | string) =>
  decodeCommand(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));

afterEach(() => {
  mockNetState.write = () => true;
});

it.effect("matches native replies to one Club action and cancels interrupted calls", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const commands = yield* Queue.unbounded<DesktopHostCommand>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    mockNetState.write = (_socket, chunk) => {
      Queue.offerUnsafe(commands, decodeChunk(chunk));
      return true;
    };
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const action = {
        kind: "open_dm",
        agentId: "agent-1",
        targetAgentId: "agent-2",
      } as const;
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      const canceled = yield* Effect.forkChild(channel.requestClubAction(action));
      const first = yield* Queue.take(commands);
      if (first.type !== "clubAction") throw new Error("Expected a Club action");
      expect(first.action).toEqual(action);
      yield* Fiber.interrupt(canceled);
      expect(yield* Queue.take(commands)).toEqual({
        type: "clubActionCancel",
        requestId: first.requestId,
      });

      const active = yield* Effect.forkChild(channel.requestClubAction(action));
      const second = yield* Queue.take(commands);
      if (second.type !== "clubAction") throw new Error("Expected the next Club action");
      yield* send({
        type: "clubActionResult",
        requestId: first.requestId,
        result: { status: "approved" },
      });
      yield* send({
        type: "clubActionResult",
        requestId: second.requestId,
        result: { status: "unavailable" },
      });
      expect(yield* Fiber.join(active)).toEqual({ status: "unavailable" });
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-club-action-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "returns promptly on timeout under backpressure, still cancels the buffered action in order, and keeps subsequent frames intact",
  () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>();
      const commands = yield* Queue.unbounded<DesktopHostCommand>();
      let backpressuredSocket: MockPipeSocket | undefined;
      let writeCalls = 0;
      vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
      // Simulate a full pipe buffer on the first write; bytes are buffered for delivery on drain.
      mockNetState.write = (socket, chunk) => {
        writeCalls += 1;
        Queue.offerUnsafe(commands, decodeChunk(chunk));
        if (writeCalls === 1) {
          backpressuredSocket = socket;
          return false;
        }
        return true;
      };
      const config = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
        const send = (event: object) =>
          Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

        const pending = yield* Effect.forkChild(ClubOwnerInput.readOwnerSession(channel));
        const first = yield* Queue.take(commands);
        if (first.type !== "clubAction") throw new Error("Expected initial Club action");
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(pending)).toBeUndefined();

        // Because the first frame was already buffered into the pipe, cancel must follow in order.
        const cancel = yield* Queue.take(commands);
        expect(cancel).toEqual({
          type: "clubActionCancel",
          requestId: first.requestId,
        });

        // Once the pipe drains, the next action frame must be intact and succeed.
        backpressuredSocket?.emit("drain");
        const next = yield* Effect.forkChild(ClubOwnerInput.readOwnerSession(channel));
        const second = yield* Queue.take(commands);
        if (second.type !== "clubAction") throw new Error("Expected follow-up Club action");
        yield* send({
          type: "clubActionResult",
          requestId: second.requestId,
          result: { status: "approved", ownerSession: "post-drain-owner" },
        });
        expect(yield* Fiber.join(next)).toBe("post-drain-owner");
      }).pipe(
        Effect.provide(
          DesktopBrowserChannel.layer.pipe(
            Layer.provide(
              ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-club-stall-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "does not block callers on congested cancel writes, ignores late replies, and serves subsequent owner sessions",
  () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>();
      const commands = yield* Queue.unbounded<DesktopHostCommand>();
      let writeCalls = 0;
      let cancelSocket: MockPipeSocket | undefined;
      vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
      mockNetState.write = (socket, chunk) => {
        writeCalls += 1;
        Queue.offerUnsafe(commands, decodeChunk(chunk));
        if (writeCalls === 2) {
          cancelSocket = socket;
          return false;
        }
        return true;
      };
      const config = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
        const send = (event: object) =>
          Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

        const pending = yield* Effect.forkChild(ClubOwnerInput.readOwnerSession(channel));
        const sent = yield* Queue.take(commands);
        expect(sent.type).toBe("clubAction");
        // Caller finishes at the 1s timeout without waiting for the congested cancel write.
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(pending)).toBeUndefined();
        const cancelCommand = yield* Queue.take(commands);
        expect(cancelCommand.type).toBe("clubActionCancel");
        // Bounded background cancel releases the write lock after 500ms even if pipe stays full.
        yield* TestClock.adjust("500 millis");
        cancelSocket?.emit("drain");

        // Late desktop reply for the timed-out request must be dropped.
        if (sent.type === "clubAction") {
          yield* send({
            type: "clubActionResult",
            requestId: sent.requestId,
            result: { status: "approved", ownerSession: "late-session" },
          });
        }

        // Subsequent owner session query (e.g. after owner switch) works cleanly.
        const next = yield* Effect.forkChild(ClubOwnerInput.readOwnerSession(channel));
        const second = yield* Queue.take(commands);
        if (second.type !== "clubAction") throw new Error("Expected second Club action");
        yield* send({
          type: "clubActionResult",
          requestId: second.requestId,
          result: { status: "approved", ownerSession: "switched-owner-session" },
        });
        expect(yield* Fiber.join(next)).toBe("switched-owner-session");
      }).pipe(
        Effect.provide(
          DesktopBrowserChannel.layer.pipe(
            Layer.provide(
              ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "desktop-browser-club-cancel-stall-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
);

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live("closes a tab's relay connection when the desktop detaches the tab", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const url = yield* channel.endpoint(key);
      const socket = new WebSocket(url);
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve()),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())),
      );

      // Playwright waits on this socket for CDP replies; it must learn the tab is gone.
      yield* send({ type: "detached", ...key });
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
