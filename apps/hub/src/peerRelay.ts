// @effect-diagnostics nodeBuiltinImport:off -- 实例间中继沿用 Node 的 HTTP 和原始升级连接。
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeTimers from "node:timers";
import { filterHubRelayHeaders, HUB_RELAY_TIMEOUT_MS } from "@t3tools/contracts";

import { NodeRelayError, relayRequestHeaders } from "./nodeRelay.ts";
import { stripHubBasePath } from "./requestPath.ts";

const TOKEN_HEADER = "x-club-hub-peer-token";
const CONNECTION_HEADER = "x-club-hub-peer-connection";

export interface HubPeerConfig {
  readonly host: string;
  readonly token: string;
}

export interface HubPeerEndpoint {
  readonly origin: () => string;
  readonly token: string;
}

export interface RelayPeer {
  readonly origin: string;
  readonly connectionId: string;
  readonly token: string;
}

export function hubPeerOrigin(host: string, port: number) {
  const version = NodeNet.isIP(host);
  if (version === 0) throw new Error("Hub 实例间中继地址必须是 IP");
  return new URL(`http://${version === 6 ? `[${host}]` : host}:${port}`).origin;
}

export function readRelayPeerConnection(headers: NodeHttp.IncomingHttpHeaders, expected?: string) {
  const token = headers[TOKEN_HEADER];
  const connection = headers[CONNECTION_HEADER];
  if (token === undefined && connection === undefined) return undefined;
  if (typeof token !== "string" || typeof connection !== "string" || !connection || !expected) {
    throw new NodeRelayError(403);
  }
  const actualBytes = Buffer.from(token);
  const expectedBytes = Buffer.from(expected);
  if (
    actualBytes.length !== expectedBytes.length ||
    !NodeCrypto.timingSafeEqual(actualBytes, expectedBytes)
  )
    throw new NodeRelayError(403);
  return connection;
}

function peerRequestOptions(peer: RelayPeer, request: NodeHttp.IncomingMessage) {
  const origin = URL.parse(peer.origin);
  const hostname = origin?.hostname.replace(/^\[|\]$/g, "");
  if (
    !origin ||
    origin.protocol !== "http:" ||
    origin.origin !== peer.origin ||
    origin.username ||
    origin.password ||
    !hostname ||
    NodeNet.isIP(hostname) === 0
  ) {
    throw new NodeRelayError(503);
  }
  return {
    hostname,
    port: origin.port || 80,
    path: stripHubBasePath(request.url ?? ""),
    method: request.method,
    headers: {
      ...relayRequestHeaders(request.headers),
      [TOKEN_HEADER]: peer.token,
      [CONNECTION_HEADER]: peer.connectionId,
    },
  };
}

export async function forwardPeerHttp(
  peer: RelayPeer,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  body: Buffer,
  signal: AbortSignal,
) {
  const options = peerRequestOptions(peer, request);
  const upstream = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    const outgoing = NodeHttp.request(
      {
        ...options,
        signal,
        headers: { ...options.headers, "content-length": String(body.length) },
      },
      (res) => {
        NodeTimers.clearTimeout(timeout);
        resolve(res);
      },
    );
    // 超时只约束响应头建立阶段，流式响应建连后随客户端连接持续推送。
    // @effect-diagnostics-next-line globalTimers:off -- 响应头到达或出错后立即清除。
    const timeout = NodeTimers.setTimeout(
      () => outgoing.destroy(new NodeRelayError(504)),
      HUB_RELAY_TIMEOUT_MS,
    );
    outgoing.once("error", (error) => {
      NodeTimers.clearTimeout(timeout);
      reject(error instanceof NodeRelayError ? error : new NodeRelayError(503));
    });
    outgoing.end(body);
  });
  response.writeHead(
    upstream.statusCode ?? 502,
    filterHubRelayHeaders(upstream.headers, [TOKEN_HEADER, CONNECTION_HEADER]),
  );
  response.flushHeaders();
  await NodeStreamPromises.pipeline(upstream, response);
}

export function forwardPeerUpgrade(
  peer: RelayPeer,
  request: NodeHttp.IncomingMessage,
  client: NodeStream.Duplex,
  head: Buffer,
  reject: (status: number) => void,
) {
  const options = peerRequestOptions(peer, request);
  const websocketHeaders = Object.fromEntries(
    Object.entries(request.headers).filter(([name]) => name.startsWith("sec-websocket-")),
  );
  const outgoing = NodeHttp.request({
    ...options,
    headers: {
      ...options.headers,
      ...websocketHeaders,
      connection: "Upgrade",
      upgrade: "websocket",
    },
  });
  // @effect-diagnostics-next-line globalTimers:off -- 只限原始 HTTP 升级，连接成功后立即取消。
  const timeout = NodeTimers.setTimeout(
    () => outgoing.destroy(new NodeRelayError(503)),
    HUB_RELAY_TIMEOUT_MS,
  );
  timeout.unref();
  let remote: NodeStream.Duplex | undefined;
  client.once("close", () => {
    NodeTimers.clearTimeout(timeout);
    outgoing.destroy();
    remote?.destroy();
  });
  outgoing.once("error", () => {
    NodeTimers.clearTimeout(timeout);
    if (!client.destroyed) reject(503);
  });
  outgoing.once("response", (response) => {
    NodeTimers.clearTimeout(timeout);
    response.resume();
    if (!client.destroyed) reject(response.statusCode ?? 502);
  });
  outgoing.once("upgrade", (response, socket, upstreamHead) => {
    NodeTimers.clearTimeout(timeout);
    if (client.destroyed) {
      socket.destroy();
      return;
    }
    remote = socket;
    socket.once("error", () => client.destroy());
    socket.once("close", () => client.destroy());
    const headers = response.rawHeaders.reduce((lines, value, index, raw) => {
      if (index % 2 === 0) lines.push(`${value}: ${raw[index + 1]}`);
      return lines;
    }, [] as string[]);
    client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length) client.write(upstreamHead);
    if (head.length) socket.write(head);
    client.pipe(socket);
    socket.pipe(client);
  });
  outgoing.end();
}
