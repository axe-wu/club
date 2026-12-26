// @effect-diagnostics nodeBuiltinImport:off -- 直接验证节点中继发送侧背压取消上游持续流。
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type { HubNodeBinaryHeader, HubNodeFrame } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeClubHubRelay, resolveClubHubRelayDpopUrl } from "./ClubHubRelay.ts";

describe("makeClubHubRelay", () => {
  it.each(["finish", "cancel"] as const)(
    "长历史等待当前分片确认后再继续，或在等待期间退出：%s",
    async (action) => {
      const payload = Buffer.alloc(3 * 1024 * 1024, "abc");
      const closed = Promise.withResolvers<void>();
      const server = NodeHttp.createServer((_request, response) => {
        response.on("close", closed.resolve);
        response.writeHead(200, { "content-type": "application/json" });
        response.write(payload);
        if (action === "finish") response.end();
      });
      server.listen(0, "127.0.0.1");
      await NodeEvents.EventEmitter.once(server, "listening");
      const { port } = server.address() as { port: number };
      const received: Buffer[] = [];
      const firstWindow = Promise.withResolvers<number>();
      const ended = Promise.withResolvers<boolean>();
      let windows = 0;
      const relay = makeClubHubRelay(port, new URL("http://localhost"), (frame) => {
        if (frame.type === "relay.http.chunk") {
          received.push(Buffer.from(frame.body, "base64"));
          if (frame.ackAt !== undefined) {
            const offset = frame.ackAt;
            if (++windows === 1) firstWindow.resolve(offset);
            else relay.receive({ type: "relay.http.ack", id: frame.id, offset });
          }
        } else if (frame.type === "relay.http.end") ended.resolve(!frame.aborted);
      });
      try {
        const id = "history";
        relay.receive({
          type: "relay.http.request",
          id,
          method: "GET",
          path: "/api/orchestration/threads/dm",
          headers: {},
          body: "",
          stream: true,
          acknowledgeChunks: true,
        });
        const offset = await firstWindow.promise;
        relay.receive({ type: "relay.http.ack", id, offset: offset - 1 });
        expect(Buffer.concat(received).length).toBe(offset);
        if (action === "cancel") {
          relay.receive({ type: "relay.http.cancel", id });
          await closed.promise;
          expect(windows).toBe(1);
        } else {
          relay.receive({ type: "relay.http.ack", id, offset });
          expect(await ended.promise).toBe(true);
          expect(Buffer.concat(received).equals(payload)).toBe(true);
          expect(windows).toBeGreaterThan(1);
        }
      } finally {
        relay.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
  it("发送侧队列返回背压拒绝时立即中止当前流并关闭本地上游连接", async () => {
    let upstreamClosed = false;
    const server = NodeHttp.createServer((request, response) => {
      response.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame" });
      response.write("chunk-1");
      response.write("chunk-2");
      request.once("close", () => {
        upstreamClosed = true;
      });
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const { port } = server.address() as { port: number };

    const sent: HubNodeFrame[] = [];
    const relay = makeClubHubRelay(port, new URL("https://hub.example/club"), (frame) => {
      sent.push(frame);
      if (frame.type === "relay.http.chunk") return false;
      return true;
    });

    try {
      relay.receive({
        type: "relay.http.request",
        id: "backpressure-1",
        method: "GET",
        path: "/stream.mjpeg",
        headers: {},
        body: "",
        stream: true,
      });

      await expect.poll(() => sent.some((f) => f.type === "relay.http.end")).toBe(true);
      await expect.poll(() => upstreamClosed).toBe(true);
      expect(sent.map((frame) => frame.type)).toEqual([
        "relay.http.head",
        "relay.http.chunk",
        "relay.http.end",
      ]);
      expect(sent[2]).toEqual({ type: "relay.http.end", id: "backpressure-1", aborted: true });
    } finally {
      relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("注入进程内中继校验头以还原 DPoP 对外 URL，并过滤伪造的 x-club-relay 头", async () => {
    const captured = Promise.withResolvers<NodeHttp.IncomingHttpHeaders>();
    const server = NodeHttp.createServer((request, response) => {
      captured.resolve(request.headers);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const { port } = server.address() as { port: number };

    const relayBase = new URL("https://club.example.test/club/api/hub/relay/env-1/");
    const done = Promise.withResolvers<void>();
    const relay = makeClubHubRelay(port, relayBase, (frame) => {
      if (frame.type === "relay.http.response") done.resolve();
    });
    try {
      relay.receive({
        type: "relay.http.request",
        id: "dpop-url-1",
        method: "POST",
        path: "/oauth/token",
        headers: {
          "x-club-relay-auth": "forged-secret",
          "x-club-relay-public-base": "https://evil.example/hijack/",
        },
        body: "",
      });
      const headers = await captured.promise;
      await done.promise;

      expect(resolveClubHubRelayDpopUrl(headers, "/oauth/token")?.href).toBe(
        "https://club.example.test/club/api/hub/relay/env-1/oauth/token",
      );
      expect(resolveClubHubRelayDpopUrl(headers, "/ws?wsTicket=abc&dpop=xyz")?.href).toBe(
        "https://club.example.test/club/api/hub/relay/env-1/ws",
      );
      expect(
        resolveClubHubRelayDpopUrl(
          {
            "x-club-relay-auth": "wrong-secret",
            "x-club-relay-public-base": relayBase.href,
          },
          "/oauth/token",
        ),
      ).toBeUndefined();
    } finally {
      relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("协商启用二进制中继模式后通过 sendBinary 传输原始字节，且仅将显式取消标记为 canceled", async () => {
    const responseJson = JSON.stringify({ payload: "x".repeat(4096) });
    const server = NodeHttp.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.once("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(Buffer.concat(chunks).length > 0 ? Buffer.concat(chunks) : responseJson);
      });
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const { port } = server.address() as { port: number };

    const binaryFrames: Array<{ header: HubNodeBinaryHeader; payload: Buffer }> = [];
    const textFrames: HubNodeFrame[] = [];
    const done = Promise.withResolvers<void>();
    const relay = makeClubHubRelay(
      port,
      new URL("https://hub.example/club"),
      (frame) => {
        textFrames.push(frame);
      },
      (header, payload) => {
        binaryFrames.push({ header, payload: Buffer.from(payload) });
        if (header.type === "relay.http.response") done.resolve();
      },
    );
    relay.setBinaryMode(true);
    try {
      const reqPayload = Buffer.from(responseJson, "utf8");
      relay.receiveBinary(
        {
          type: "relay.http.request",
          id: "bin-req-1",
          method: "POST",
          path: "/echo",
          headers: { "content-type": "application/json" },
        },
        reqPayload,
      );
      await done.promise;
      expect(textFrames).toEqual([]);
      expect(binaryFrames).toHaveLength(1);
      expect(binaryFrames[0]?.header).toMatchObject({
        type: "relay.http.response",
        id: "bin-req-1",
        status: 200,
      });
      expect(binaryFrames[0]?.payload.equals(reqPayload)).toBe(true);
      // 正常完成的请求不会被误判为已取消
      expect(relay.isHttpRequestCanceled("bin-req-1")).toBe(false);
      relay.receive({ type: "relay.http.cancel", id: "bin-req-2" });
      expect(relay.isHttpRequestCanceled("bin-req-2")).toBe(true);
    } finally {
      relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
