import * as NodeEvents from "node:events";
import {
  decodeHubRelayBinaryFrame,
  encodeHubRelayBinaryFrame,
  HubNodeServerBinaryHeader,
  type HubNodeServerFrame,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";

import {
  makeNodeRelay,
  MAX_WS_PREOPEN_FRAMES,
  NodeRelayError,
  nodeRelayTarget,
  RELAY_HTML_CONTENT_SECURITY_POLICY,
  relayContentSecurityPolicy,
} from "./nodeRelay.ts";
import { parseHubRequestUrl } from "./requestPath.ts";

describe("parseHubRequestUrl", () => {
  it("兼容可选 /club 前缀并拒绝双斜杠、反斜杠、点段穿越和重复前缀", () => {
    expect(parseHubRequestUrl("/api/hub/me?a=1")?.pathname).toBe("/api/hub/me");
    expect(parseHubRequestUrl("/club/api/hub/me?a=1")?.pathname).toBe("/api/hub/me");
    expect(parseHubRequestUrl("/club/api/hub/me?a=1")?.searchParams.get("a")).toBe("1");
    expect(
      parseHubRequestUrl("/club/.well-known/oauth-protected-resource/club/api/hub")?.pathname,
    ).toBe("/.well-known/oauth-protected-resource/club/api/hub");
    expect(parseHubRequestUrl("/club/ws/client?ticket=t1")?.pathname).toBe("/ws/client");
    // 重复 /club 前缀仅剥除一层，不会误命中真实接口
    expect(parseHubRequestUrl("/club/club/api/hub/healthz")?.pathname).toBe(
      "/club/api/hub/healthz",
    );
    expect(parseHubRequestUrl("/club//api/hub/healthz")?.pathname).toBe("/club//api/hub/healthz");
    expect(parseHubRequestUrl("/club//evil.test/api/hub/healthz")?.pathname).toBe(
      "/club//evil.test/api/hub/healthz",
    );
    for (const invalid of [
      "//evil.test/api/hub/healthz",
      "/\\evil.test/api/hub/healthz",
      "/club/\\evil.test/api/hub/healthz",
      "/club/../api/hub/healthz",
      "/club/./api/hub/healthz",
      "/club/%2e%2e/api/hub/healthz",
      "/club/.%2E/api/hub/healthz",
      "http://evil.test/api/hub/healthz",
    ]) {
      expect(parseHubRequestUrl(invalid)).toBeNull();
    }
  });
});

describe("nodeRelayTarget", () => {
  it("无损兼容可选 /club 前缀并保留原始 %3A、%2F、%20 等百分号编码", () => {
    const encodedHistory =
      "/api/orchestration/threads/thread%3Amcp%3A123%3A0/history?cursor=c1&limit=20";
    expect(nodeRelayTarget(`/api/hub/relay/node-1${encodedHistory}`)).toEqual({
      nodeId: "node-1",
      path: encodedHistory,
    });
    expect(nodeRelayTarget(`/club/api/hub/relay/node-1${encodedHistory}`)).toEqual({
      nodeId: "node-1",
      path: encodedHistory,
    });
    expect(
      nodeRelayTarget("/club/api/hub/relay/node-1/api/assets/tok/a%2Fb%20c%25d.html?download=1"),
    ).toEqual({
      nodeId: "node-1",
      path: "/api/assets/tok/a%2Fb%20c%25d.html?download=1",
    });
    expect(nodeRelayTarget("/club/api/hub/relay/node-1")).toEqual({
      nodeId: "node-1",
      path: "/",
    });
    expect(nodeRelayTarget("/club/api/hub/relay/node-1?upload=1")).toEqual({
      nodeId: "node-1",
      path: "/?upload=1",
    });
  });

  it("拒绝重复前缀、双斜杠、反斜杠、路径穿越及伪造前缀", () => {
    for (const bad of [
      "/club/club/api/hub/relay/node-1/api/session",
      "/club//api/hub/relay/node-1/api/session",
      "/club/\\api/hub/relay/node-1/api/session",
      "/club/../api/hub/relay/node-1/api/session",
      "/club/./api/hub/relay/node-1/api/session",
      "/clubfoo/api/hub/relay/node-1/api/session",
      "/CLUB/api/hub/relay/node-1/api/session",
    ]) {
      expect(nodeRelayTarget(bad)).toBeUndefined();
    }
    expect(() => nodeRelayTarget("/club/api/hub/relay/node-1//evil")).toThrow(NodeRelayError);
    expect(() => nodeRelayTarget("/club/api/hub/relay/../node-1/api/session")).toThrow(
      NodeRelayError,
    );
  });
});

describe("relayContentSecurityPolicy", () => {
  it("允许 /api/assets 内联 HTML 保留无同源权限的交互沙箱策略", () => {
    expect(
      relayContentSecurityPolicy("/api/assets/token/Demo.html", {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": RELAY_HTML_CONTENT_SECURITY_POLICY,
      }),
    ).toBe(RELAY_HTML_CONTENT_SECURITY_POLICY);

    expect(
      relayContentSecurityPolicy("/api/assets/token/Demo.html", {
        "content-type": "text/html; charset=utf-8",
      }),
    ).toBe(RELAY_HTML_CONTENT_SECURITY_POLICY);
  });

  it("允许访客分享页渲染路由保留交互沙箱策略", () => {
    expect(
      relayContentSecurityPolicy("/api/guest/share-1/render?itemId=item-1", {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": RELAY_HTML_CONTENT_SECURITY_POLICY,
      }),
    ).toBe(RELAY_HTML_CONTENT_SECURITY_POLICY);
  });

  it("保留节点更严格的 CSP 并与不含 allow-same-origin 的策略取交集", () => {
    expect(
      relayContentSecurityPolicy("/api/assets/token/strict.html", {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; sandbox",
      }),
    ).toEqual(["default-src 'none'; sandbox", RELAY_HTML_CONTENT_SECURITY_POLICY]);

    expect(
      relayContentSecurityPolicy("/api/assets/token/hostile.html", {
        "content-type": "text/html",
        "content-security-policy": "sandbox allow-same-origin allow-scripts allow-top-navigation",
      }),
    ).toEqual([
      "sandbox allow-same-origin allow-scripts allow-top-navigation",
      RELAY_HTML_CONTENT_SECURITY_POLICY,
    ]);
  });

  it("对附件下载、非 HTML、路径穿越及非资产路径保持严格裸 sandbox", () => {
    expect(
      relayContentSecurityPolicy("/api/assets/token/Demo.html?download=1", {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": 'attachment; filename="Demo.html"',
      }),
    ).toBe("sandbox");

    expect(
      relayContentSecurityPolicy("/api/assets/token/icon.svg", {
        "content-type": "image/svg+xml",
      }),
    ).toBe("sandbox");

    expect(
      relayContentSecurityPolicy("/api/assets/../evil.html", {
        "content-type": "text/html; charset=utf-8",
      }),
    ).toBe("sandbox");

    expect(
      relayContentSecurityPolicy("/evil.html", {
        "content-type": "text/html; charset=utf-8",
      }),
    ).toBe("sandbox");
  });
});

class FakeWebSocket extends NodeEvents.EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<{ readonly data: string | Buffer; readonly binary?: boolean }> = [];
  closed?: { readonly code: number | undefined; readonly reason: string | undefined };
  terminated = false;

  send(data: string | Buffer, optionsOrCb?: { binary?: boolean } | ((err?: Error) => void)) {
    if (typeof optionsOrCb === "function") {
      this.sent.push({ data });
      optionsOrCb();
      return;
    }
    this.sent.push({
      data,
      ...(optionsOrCb?.binary !== undefined ? { binary: optionsOrCb.binary } : {}),
    });
  }

  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = WebSocket.CLOSED;
  }

  terminate() {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }
}

describe("makeNodeRelay", () => {
  it("缓冲客户端 upgrade 完成前提前到达的 WebSocket 首帧并在 attach 后按序冲洗", () => {
    const nodeSocket = new FakeWebSocket();
    const relay = makeNodeRelay(nodeSocket as unknown as WebSocket);
    let attachClient: ((ws: WebSocket) => void) | undefined;
    const reject = vi.fn();

    relay.upgrade(
      { path: "/api/preview-stream/ws", headers: {}, protocols: [] },
      new AbortController().signal,
      (_protocol, attach) => {
        attachClient = attach;
      },
      reject,
    );

    const openFrame = JSON.parse(String(nodeSocket.sent[0]!.data)) as Extract<
      HubNodeServerFrame,
      { type: "relay.ws.open" }
    >;
    expect(openFrame.type).toBe("relay.ws.open");

    // 节点在客户端 handleUpgrade 回调执行前就连续推送首帧控制消息与 JPEG 二进制帧。
    const firstControl = JSON.stringify({ type: "control", controller: "agent" });
    const firstJpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
    relay.receive({ type: "relay.ws.opened", streamId: openFrame.streamId, protocol: "" });
    relay.receive({
      type: "relay.ws.data",
      streamId: openFrame.streamId,
      binary: false,
      body: Buffer.from(firstControl).toString("base64"),
    });
    relay.receive({
      type: "relay.ws.data",
      streamId: openFrame.streamId,
      binary: true,
      body: firstJpeg.toString("base64"),
    });

    const clientSocket = new FakeWebSocket();
    expect(attachClient).toBeDefined();
    attachClient!(clientSocket as unknown as WebSocket);

    expect(reject).not.toHaveBeenCalled();
    expect(clientSocket.sent).toEqual([
      { data: Buffer.from(firstControl), binary: false },
      { data: firstJpeg, binary: true },
    ]);
  });

  it("流式 HTTP 中继实时透传响应头与分片并在客户端断开时向节点发 cancel", async () => {
    const nodeSocket = new FakeWebSocket();
    const relay = makeNodeRelay(nodeSocket as unknown as WebSocket);
    const controller = new AbortController();
    const events: string[] = [];

    const requestPromise = relay.requestStream(
      {
        method: "GET",
        path: "/api/device-hub/vendor/serve-sim/helper/sim/stream.mjpeg",
        headers: {},
        body: "",
      },
      controller.signal,
      {
        onBuffered: () => events.push("buffered"),
        onHead: (head) =>
          events.push(`head:${head.status}:${String(head.headers["content-type"])}`),
        onChunk: (chunk) => events.push(`chunk:${chunk.toString()}`),
        onEnd: (aborted) => events.push(`end:${String(aborted)}`),
      },
    );

    const reqFrame = JSON.parse(String(nodeSocket.sent[0]!.data)) as Extract<
      HubNodeServerFrame,
      { type: "relay.http.request" }
    >;
    expect(reqFrame.stream).toBe(true);

    relay.receive({
      type: "relay.http.head",
      id: reqFrame.id,
      status: 200,
      headers: { "content-type": "multipart/x-mixed-replace; boundary=frame" },
    });
    relay.receive({
      type: "relay.http.chunk",
      id: reqFrame.id,
      body: Buffer.from("frame-1").toString("base64"),
    });
    relay.receive({
      type: "relay.http.chunk",
      id: reqFrame.id,
      body: Buffer.from("frame-2").toString("base64"),
    });
    expect(events).toEqual([
      "head:200:multipart/x-mixed-replace; boundary=frame",
      "chunk:frame-1",
      "chunk:frame-2",
    ]);

    // 客户端主动离开预览页，立刻中止并通知节点释放上游模拟器视频流。
    controller.abort();
    await requestPromise;
    expect(events).toEqual([
      "head:200:multipart/x-mixed-replace; boundary=frame",
      "chunk:frame-1",
      "chunk:frame-2",
      "end:true",
    ]);
    const cancelFrame = JSON.parse(String(nodeSocket.sent[1]!.data)) as HubNodeServerFrame;
    expect(cancelFrame).toEqual({ type: "relay.http.cancel", id: reqFrame.id });
  });

  it("长历史只在客户端写完后确认分片，断开后忽略迟到的写入回调", async () => {
    const socket = new FakeWebSocket();
    const relay = makeNodeRelay(socket as unknown as WebSocket);
    const controller = new AbortController();
    const writes: Array<() => void> = [];
    const request = relay.requestStream(
      {
        method: "GET",
        path: "/api/orchestration/threads/demo",
        headers: {},
        body: "",
        acknowledgeChunks: true,
      },
      controller.signal,
      {
        onHead() {},
        onBuffered() {},
        onEnd() {},
        onChunk(_chunk, written) {
          if (written) writes.push(written);
        },
      },
    );
    const { id } = JSON.parse(String(socket.sent[0]!.data)) as { id: string };
    relay.receive({ type: "relay.http.head", id, status: 200, headers: {} });
    relay.receive({ type: "relay.http.chunk", id, body: "YQ==", ackAt: 1 });
    expect(socket.sent).toHaveLength(1);
    writes[0]!();
    expect(JSON.parse(String(socket.sent[1]!.data))).toEqual({
      type: "relay.http.ack",
      id,
      offset: 1,
    });
    relay.receive({ type: "relay.http.chunk", id, body: "Yg==", ackAt: 2 });
    controller.abort();
    await request;
    writes[1]!();
    expect(socket.sent).toHaveLength(3);
    expect(JSON.parse(String(socket.sent[2]!.data))).toEqual({ type: "relay.http.cancel", id });
  });

  it("WS 预开缓冲超过帧数上限（含零长度帧）时拒绝升级并关闭上游流", () => {
    const nodeSocket = new FakeWebSocket();
    const relay = makeNodeRelay(nodeSocket as unknown as WebSocket);
    const reject = vi.fn();

    relay.upgrade(
      { path: "/api/preview-stream/ws", headers: {}, protocols: [] },
      new AbortController().signal,
      () => {},
      reject,
    );

    const openFrame = JSON.parse(String(nodeSocket.sent[0]!.data)) as Extract<
      HubNodeServerFrame,
      { type: "relay.ws.open" }
    >;
    relay.receive({ type: "relay.ws.opened", streamId: openFrame.streamId, protocol: "" });

    for (let i = 0; i <= MAX_WS_PREOPEN_FRAMES; i += 1) {
      relay.receive({
        type: "relay.ws.data",
        streamId: openFrame.streamId,
        binary: true,
        body: "",
      });
    }

    expect(reject).toHaveBeenCalledWith(502);
    const closeFrame = JSON.parse(String(nodeSocket.sent[1]!.data)) as HubNodeServerFrame;
    expect(closeFrame).toEqual({ type: "relay.ws.close", streamId: openFrame.streamId });
  });

  it("流式响应背压超限时中止当前流并通知节点 cancel", async () => {
    const nodeSocket = new FakeWebSocket();
    const relay = makeNodeRelay(nodeSocket as unknown as WebSocket);
    const events: string[] = [];

    const requestPromise = relay.requestStream(
      {
        method: "GET",
        path: "/api/device-hub/vendor/serve-sim/helper/sim/stream.avcc",
        headers: {},
        body: "",
      },
      new AbortController().signal,
      {
        onBuffered: () => events.push("buffered"),
        onHead: () => events.push("head"),
        onChunk: () => {
          throw new NodeRelayError(502);
        },
        onEnd: (aborted) => events.push(`end:${String(aborted)}`),
      },
    );

    const reqFrame = JSON.parse(String(nodeSocket.sent[0]!.data)) as Extract<
      HubNodeServerFrame,
      { type: "relay.http.request" }
    >;
    relay.receive({
      type: "relay.http.head",
      id: reqFrame.id,
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    relay.receive({
      type: "relay.http.chunk",
      id: reqFrame.id,
      body: Buffer.from("overflow-chunk").toString("base64"),
    });

    await requestPromise;
    expect(events).toEqual(["head", "end:true"]);
    const cancelFrame = JSON.parse(String(nodeSocket.sent[1]!.data)) as HubNodeServerFrame;
    expect(cancelFrame).toEqual({ type: "relay.http.cancel", id: reqFrame.id });
  });

  it("启用 binary 模式后收发 HTTP 与 WS 载荷均走原始二进制帧，不经 Base64 膨胀", async () => {
    const nodeSocket = new FakeWebSocket();
    const relay = makeNodeRelay(nodeSocket as unknown as WebSocket, { binary: true });

    const reqBody = Buffer.from(JSON.stringify({ hello: "binary-request" }), "utf8");
    const bufferedBodies: Array<Buffer | string> = [];
    const reqPromise = relay.requestStream(
      {
        method: "POST",
        path: "/api/orchestration/threads/t-1/bounded?window=compact",
        headers: { "content-type": "application/json" },
        body: reqBody,
      },
      new AbortController().signal,
      {
        onBuffered: (res) => bufferedBodies.push(res.body),
        onHead: () => {},
        onChunk: () => {},
        onEnd: () => {},
      },
    );

    const outboundRaw = nodeSocket.sent[0]!.data;
    expect(outboundRaw).toBeInstanceOf(Uint8Array);
    const decodedReq = decodeHubRelayBinaryFrame(
      outboundRaw as Uint8Array,
      HubNodeServerBinaryHeader,
    );
    expect(decodedReq?.header.type).toBe("relay.http.request");
    expect(Buffer.from(decodedReq!.payload).equals(reqBody)).toBe(true);

    const respBody = Buffer.from(JSON.stringify({ items: [1, 2, 3] }), "utf8");
    relay.receiveBinary(
      {
        type: "relay.http.response",
        id: (
          decodedReq!.header as Extract<HubNodeServerBinaryHeader, { type: "relay.http.request" }>
        ).id,
        status: 200,
        headers: { "content-type": "application/json" },
      },
      respBody,
    );
    await reqPromise;
    expect(Buffer.isBuffer(bufferedBodies[0])).toBe(true);
    expect((bufferedBodies[0] as Buffer).equals(respBody)).toBe(true);

    // 验证 WS 双向二进制透传与零 Base64
    const clientSocket = new FakeWebSocket();
    relay.upgrade(
      { path: "/ws", headers: {}, protocols: [] },
      new AbortController().signal,
      (_protocol, attach) => attach(clientSocket as unknown as WebSocket),
      () => {},
    );
    const openFrame = JSON.parse(String(nodeSocket.sent[1]!.data)) as Extract<
      HubNodeServerFrame,
      { type: "relay.ws.open" }
    >;
    relay.receive({ type: "relay.ws.opened", streamId: openFrame.streamId, protocol: "" });

    const wsPayload = Buffer.from('{"rpc":"subscribeThread"}', "utf8");
    relay.receiveBinary(
      { type: "relay.ws.data", streamId: openFrame.streamId, binary: false },
      wsPayload,
    );
    expect((clientSocket.sent[0]!.data as Buffer).equals(wsPayload)).toBe(true);
    expect(clientSocket.sent[0]!.binary).toBe(false);

    const binaryRoundTrip = encodeHubRelayBinaryFrame(
      { type: "relay.ws.data", streamId: openFrame.streamId, binary: false },
      wsPayload,
    );
    expect(binaryRoundTrip.byteLength).toBeLessThan(
      Buffer.byteLength(
        JSON.stringify({
          type: "relay.ws.data",
          streamId: openFrame.streamId,
          binary: false,
          body: wsPayload.toString("base64"),
        }),
      ),
    );
  });
});
