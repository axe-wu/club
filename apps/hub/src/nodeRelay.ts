// @effect-diagnostics nodeBuiltinImport:off -- 中继使用 Node 原生 HTTP 与 WebSocket。
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeTimers from "node:timers";
import {
  encodeHubRelayBinaryFrame,
  filterHubRelayHeaders,
  HUB_RELAY_BODY_MAX_BYTES,
  HUB_RELAY_PATH,
  HUB_RELAY_TIMEOUT_MS,
  hubRelayCloseCode,
  type HubNodeBinaryHeader,
  type HubNodeFrame,
  type HubNodeServerBinaryHeader,
  type HubNodeServerFrame,
} from "@t3tools/contracts";
import { WebSocket } from "ws";

import { stripHubBasePath } from "./requestPath.ts";

type HttpFrame = Extract<
  HubNodeFrame,
  { type: "relay.http.response" | "relay.http.head" | "relay.http.chunk" | "relay.http.end" }
>;
type HttpResponse = Extract<HubNodeFrame, { type: "relay.http.response" }>;
type HttpHead = Extract<HubNodeFrame, { type: "relay.http.head" }>;
type WsClose = Extract<HubNodeFrame, { type: "relay.ws.close" }>;

export interface RelayBufferedHttpResponse {
  readonly id: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly body: Buffer | string;
}

export interface RelayHttpStreamCallbacks {
  readonly onBuffered: (response: RelayBufferedHttpResponse) => void;
  readonly onHead: (head: HttpHead) => void;
  readonly onChunk: (chunk: Buffer, written?: () => void) => void;
  readonly onEnd: (aborted: boolean) => void;
}

export type RelayHttpRequestInput = Omit<
  Extract<HubNodeServerFrame, { type: "relay.http.request" }>,
  "type" | "id" | "stream" | "body"
> & {
  readonly body: Buffer | string;
};

// @effect-diagnostics-next-line extendsNativeError:off -- 原生 HTTP Promise 入口按实例识别中继状态。
export class NodeRelayError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("电脑中继请求未完成");
    this.status = status;
  }
}

export function nodeRelayTarget(url: string) {
  const normalized = stripHubBasePath(url);
  if (!normalized.startsWith(HUB_RELAY_PATH)) return undefined;
  const match = /^([A-Za-z0-9_-]{1,128})(\/[^?]*)?(\?.*)?$/.exec(
    normalized.slice(HUB_RELAY_PATH.length),
  );
  const path = (match?.[2] ?? "/") + (match?.[3] ?? "");
  if (!match || !/^\/(?!\/)[^\s\\#]*$/.test(path)) throw new NodeRelayError(400);
  return { nodeId: match[1]!, path };
}

// 与 apps/server/src/http.ts 的 HTML_CONTENT_SECURITY_POLICY 保持一致：
// 不含 allow-same-origin，保持不透明源，避免节点 HTML 获得 Hub 同源权限；
// 同时允许 /api/assets 与访客分享渲染页中的内联脚本与交互表单正常执行。
export const RELAY_HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const GUEST_RENDER_PATH_PATTERN = /^\/api\/guest\/[^/]+\/render$/;
export const MAX_WS_PREOPEN_FRAMES = 256;
export const HUB_RELAY_STREAM_BUFFER_MAX_BYTES = 4 * 1024 * 1024;

function isInteractiveHtmlRelayResponse(
  path: string,
  headers: Readonly<Record<string, string | string[]>>,
): boolean {
  let pathname: string;
  try {
    pathname = new URL(path, "http://relay.invalid").pathname;
  } catch {
    return false;
  }
  if (!pathname.startsWith("/api/assets/") && !GUEST_RENDER_PATH_PATTERN.test(pathname)) {
    return false;
  }
  const contentType = headers["content-type"];
  if (typeof contentType !== "string") return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "text/html") return false;
  const disposition = headers["content-disposition"];
  const dispositions =
    disposition === undefined ? [] : typeof disposition === "string" ? [disposition] : disposition;
  return !dispositions.some((value) => /^\s*attachment(?:\s*;|\s*$)/i.test(value));
}

export function relayContentSecurityPolicy(
  path: string,
  headers: Readonly<Record<string, string | string[]>>,
): string | string[] {
  const required = isInteractiveHtmlRelayResponse(path, headers)
    ? RELAY_HTML_CONTENT_SECURITY_POLICY
    : "sandbox";
  const existing = headers["content-security-policy"];
  if (existing === undefined) return required;
  if (Array.isArray(existing)) {
    return existing.some((value) => value.trim() === required) ? existing : [...existing, required];
  }
  return existing.trim() === required ? required : [existing, required];
}

export function relayRequestHeaders(headers: NodeHttp.IncomingHttpHeaders) {
  const excluded = Object.keys(headers).filter(
    (name) =>
      name === "host" ||
      name === "expect" ||
      name === "forwarded" ||
      name === "cf-connecting-ip" ||
      name === "x-real-ip" ||
      name.startsWith("x-club-relay") ||
      name.startsWith("x-club-hub-peer-") ||
      name.startsWith("x-forwarded-") ||
      name.startsWith("sec-websocket-"),
  );
  return { ...filterHubRelayHeaders(headers, excluded), "x-club-relay": "1" };
}

export function makeNodeRelay(socket: WebSocket, options?: { readonly binary?: boolean }) {
  let binaryMode = options?.binary === true;
  const requests = new Map<
    string,
    {
      readonly receive: (frame: HttpFrame) => void;
      readonly receiveBinaryResponse: (
        header: Extract<HubNodeBinaryHeader, { type: "relay.http.response" }>,
        payload: Buffer,
      ) => void;
      readonly receiveBinaryChunk: (
        header: Extract<HubNodeBinaryHeader, { type: "relay.http.chunk" }>,
        payload: Buffer,
      ) => void;
      readonly disconnect: () => void;
    }
  >();
  const streams = new Map<
    string,
    {
      receive: (frame: Extract<HubNodeFrame, { streamId: string }>) => void;
      receiveBinaryData: (
        header: Extract<HubNodeBinaryHeader, { type: "relay.ws.data" }>,
        payload: Buffer,
      ) => void;
      disconnect: () => void;
    }
  >();
  const send = (frame: HubNodeServerFrame) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame), (error) => {
      if (error) socket.terminate();
    });
    return true;
  };
  const sendBinary = (header: HubNodeServerBinaryHeader, payload: Uint8Array) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(encodeHubRelayBinaryFrame(header, payload), { binary: true }, (error) => {
      if (error) socket.terminate();
    });
    return true;
  };

  function requestStream(
    input: RelayHttpRequestInput,
    signal: AbortSignal,
    callbacks: RelayHttpStreamCallbacks,
  ) {
    const id = NodeCrypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      let headSent = false;
      let settled = false;
      const cleanup = () => {
        requests.delete(id);
        NodeTimers.clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (headSent) {
          callbacks.onEnd(true);
          resolve();
        } else {
          reject(error);
        }
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const cancel = () => {
        if (settled) return;
        fail(new NodeRelayError(499));
        send({ type: "relay.http.cancel", id });
      };
      // @effect-diagnostics-next-line globalTimers:off -- 生命周期由原生中继连接关闭回调管理。
      const timeout = NodeTimers.setTimeout(() => {
        fail(new NodeRelayError(504));
        send({ type: "relay.http.cancel", id });
      }, HUB_RELAY_TIMEOUT_MS);

      const handleChunk = (bytes: Buffer, ackAt?: number) => {
        if (!headSent) return;
        if (bytes.length > HUB_RELAY_BODY_MAX_BYTES) {
          send({ type: "relay.http.cancel", id });
          fail(new NodeRelayError(502));
          return;
        }
        try {
          if (bytes.length > 0) {
            callbacks.onChunk(
              bytes,
              input.acknowledgeChunks && ackAt !== undefined
                ? () => {
                    if (!settled) send({ type: "relay.http.ack", id, offset: ackAt });
                  }
                : undefined,
            );
          }
        } catch (error) {
          send({ type: "relay.http.cancel", id });
          fail(error);
        }
      };

      requests.set(id, {
        receive(frame) {
          if (settled) return;
          if (frame.type === "relay.http.response") {
            if (headSent) {
              fail(new NodeRelayError(502));
              return;
            }
            try {
              callbacks.onBuffered(frame);
              succeed();
            } catch (error) {
              fail(error);
            }
            return;
          }
          if (frame.type === "relay.http.head") {
            if (headSent) return;
            NodeTimers.clearTimeout(timeout);
            try {
              callbacks.onHead(frame);
              headSent = true;
            } catch (error) {
              send({ type: "relay.http.cancel", id });
              fail(error);
            }
            return;
          }
          if (frame.type === "relay.http.chunk") {
            if (!headSent) return;
            handleChunk(Buffer.from(frame.body, "base64"), frame.ackAt);
            return;
          }
          if (frame.type === "relay.http.end") {
            if (!headSent) {
              fail(new NodeRelayError(502));
              return;
            }
            callbacks.onEnd(frame.aborted === true);
            succeed();
          }
        },
        receiveBinaryResponse(header, payload) {
          if (settled) return;
          if (headSent) {
            fail(new NodeRelayError(502));
            return;
          }
          try {
            callbacks.onBuffered({
              id: header.id,
              status: header.status,
              headers: header.headers,
              body: payload,
            });
            succeed();
          } catch (error) {
            fail(error);
          }
        },
        receiveBinaryChunk(header, payload) {
          if (settled) return;
          handleChunk(payload, header.ackAt);
        },
        disconnect: () => fail(new NodeRelayError(503)),
      });

      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
      } else {
        const sent = binaryMode
          ? sendBinary(
              {
                type: "relay.http.request",
                id,
                method: input.method,
                path: input.path,
                headers: input.headers,
                stream: true,
                ...(input.acknowledgeChunks ? { acknowledgeChunks: true as const } : {}),
              },
              Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body, "base64"),
            )
          : send({
              type: "relay.http.request",
              id,
              method: input.method,
              path: input.path,
              headers: input.headers,
              body: Buffer.isBuffer(input.body) ? input.body.toString("base64") : input.body,
              stream: true,
              ...(input.acknowledgeChunks ? { acknowledgeChunks: true as const } : {}),
            });
        if (!sent) {
          fail(new NodeRelayError(503));
        }
      }
    });
  }

  function request(input: RelayHttpRequestInput, signal: AbortSignal) {
    let buffered: RelayBufferedHttpResponse | undefined;
    let streamedHead: HttpHead | undefined;
    const streamedChunks: Buffer[] = [];
    let streamedBytes = 0;
    return requestStream(input, signal, {
      onBuffered(response) {
        buffered = response;
      },
      onHead(head) {
        streamedHead = head;
      },
      onChunk(chunk) {
        streamedBytes += chunk.length;
        if (streamedBytes > HUB_RELAY_BODY_MAX_BYTES) throw new NodeRelayError(502);
        streamedChunks.push(chunk);
      },
      onEnd(aborted) {
        if (aborted) throw new NodeRelayError(502);
      },
    }).then((): HttpResponse => {
      if (buffered) {
        return {
          type: "relay.http.response",
          id: buffered.id,
          status: buffered.status,
          headers: buffered.headers,
          body: Buffer.isBuffer(buffered.body) ? buffered.body.toString("base64") : buffered.body,
        };
      }
      if (!streamedHead) throw new NodeRelayError(502);
      return {
        type: "relay.http.response",
        id: streamedHead.id,
        status: streamedHead.status,
        headers: streamedHead.headers,
        body: Buffer.concat(streamedChunks, streamedBytes).toString("base64"),
      };
    });
  }

  function upgrade(
    input: Omit<Extract<HubNodeServerFrame, { type: "relay.ws.open" }>, "type" | "streamId">,
    signal: AbortSignal,
    open: (protocol: string, attach: (client: WebSocket) => void) => void,
    reject: (status: number) => void,
  ) {
    const streamId = NodeCrypto.randomUUID();
    let client: WebSocket | undefined;
    let opened = false;
    let pendingBytes = 0;
    let pendingClose: WsClose | undefined;
    const pendingFrames: Array<{ readonly binary: boolean; readonly bytes: Buffer }> = [];
    const cleanup = () => {
      streams.delete(streamId);
      pendingFrames.length = 0;
      pendingBytes = 0;
      NodeTimers.clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (!streams.has(streamId)) return;
      cleanup();
      send({ type: "relay.ws.close", streamId });
    };
    const close = (frame?: WsClose, failure = 502) => {
      cleanup();
      if (client) {
        const reason = frame?.reason;
        client.close(
          frame ? hubRelayCloseCode(frame.code) : 1011,
          reason && Buffer.byteLength(reason) <= 123 ? reason : undefined,
        );
      } else if (!signal.aborted) reject(frame?.status ?? failure);
    };
    const deliverToClient = (ws: WebSocket, bytes: Buffer, binary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      if (bytes.length > HUB_RELAY_BODY_MAX_BYTES || ws.bufferedAmount > HUB_RELAY_BODY_MAX_BYTES) {
        cancel();
        ws.close(1009);
        return false;
      }
      ws.send(bytes, { binary });
      return true;
    };
    // @effect-diagnostics-next-line globalTimers:off -- 生命周期由原生中继连接关闭回调管理。
    const timeout = NodeTimers.setTimeout(() => {
      close(undefined, 504);
      send({ type: "relay.ws.close", streamId });
    }, HUB_RELAY_TIMEOUT_MS);
    streams.set(streamId, {
      receive(frame) {
        if (frame.type === "relay.ws.close") {
          if (opened && !client) {
            pendingClose = frame;
            return;
          }
          close(frame);
        } else if (frame.type === "relay.ws.opened" && !opened) {
          opened = true;
          if (frame.protocol && !input.protocols.includes(frame.protocol)) {
            close();
            send({ type: "relay.ws.close", streamId });
            return;
          }
          open(frame.protocol, (ws) => {
            if (!streams.has(streamId)) {
              ws.terminate();
              return;
            }
            client = ws;
            NodeTimers.clearTimeout(timeout);
            ws.on("error", () => ws.terminate());
            ws.once("close", (code, reason) => {
              if (!streams.has(streamId)) return;
              cleanup();
              const closeCode = hubRelayCloseCode(code);
              send({
                type: "relay.ws.close",
                streamId,
                ...(closeCode === undefined ? {} : { code: closeCode }),
                reason: reason.toString(),
              });
            });
            ws.on("message", (data, binary) => {
              const totalBytes = Buffer.isBuffer(data)
                ? data.byteLength
                : Array.isArray(data)
                  ? data.reduce((sum, part) => sum + part.byteLength, 0)
                  : data.byteLength;
              if (totalBytes > HUB_RELAY_BODY_MAX_BYTES) {
                ws.close(1009, "message too large");
                return;
              }
              const body = Buffer.isBuffer(data)
                ? data
                : Array.isArray(data)
                  ? Buffer.concat(data, totalBytes)
                  : Buffer.from(data);
              if (binaryMode) {
                sendBinary({ type: "relay.ws.data", streamId, binary }, body);
              } else {
                send({ type: "relay.ws.data", streamId, binary, body: body.toString("base64") });
              }
            });
            // 冲洗客户端升级完成前提前到达的节点帧，防止首帧丢失（如浏览器预览首帧 ack 死锁）。
            const queued = pendingFrames.splice(0, pendingFrames.length);
            pendingBytes = 0;
            for (const queuedFrame of queued) {
              if (!deliverToClient(ws, queuedFrame.bytes, queuedFrame.binary)) {
                return;
              }
            }
            if (pendingClose) {
              const delayedClose = pendingClose;
              pendingClose = undefined;
              close(delayedClose);
            }
          });
        } else if (frame.type === "relay.ws.data") {
          handleWsData(Buffer.from(frame.body, "base64"), frame.binary);
        }
      },
      receiveBinaryData(header, payload) {
        handleWsData(payload, header.binary);
      },
      disconnect: () => close(undefined, 503),
    });
    const handleWsData = (bytes: Buffer, binary: boolean) => {
      if (client) {
        deliverToClient(client, bytes, binary);
        return;
      }
      if (
        pendingFrames.length >= MAX_WS_PREOPEN_FRAMES ||
        bytes.length > HUB_RELAY_BODY_MAX_BYTES ||
        pendingBytes + bytes.length > HUB_RELAY_BODY_MAX_BYTES
      ) {
        close(undefined, 502);
        send({ type: "relay.ws.close", streamId });
        return;
      }
      pendingBytes += bytes.length;
      pendingFrames.push({ binary, bytes });
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else if (!send({ type: "relay.ws.open", streamId, ...input })) close(undefined, 503);
  }

  return {
    request,
    requestStream,
    upgrade,
    setBinaryMode(enabled: boolean) {
      binaryMode = enabled;
    },
    receive(frame: Extract<HubNodeFrame, { type: `relay.${string}` }>) {
      if (
        frame.type === "relay.http.response" ||
        frame.type === "relay.http.head" ||
        frame.type === "relay.http.chunk" ||
        frame.type === "relay.http.end"
      ) {
        requests.get(frame.id)?.receive(frame);
      } else {
        streams.get(frame.streamId)?.receive(frame);
      }
    },
    receiveBinary(header: HubNodeBinaryHeader, payload: Buffer) {
      if (header.type === "relay.http.response") {
        requests.get(header.id)?.receiveBinaryResponse(header, payload);
      } else if (header.type === "relay.http.chunk") {
        requests.get(header.id)?.receiveBinaryChunk(header, payload);
      } else {
        streams.get(header.streamId)?.receiveBinaryData(header, payload);
      }
    },
    disconnect() {
      for (const req of requests.values()) req.disconnect();
      for (const stream of streams.values()) stream.disconnect();
    },
  };
}
