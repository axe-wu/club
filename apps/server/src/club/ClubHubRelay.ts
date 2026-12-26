// @effect-diagnostics nodeBuiltinImport:off -- 中继保留 HTTP 原始字节、重复响应头、WebSocket 帧类型与进程内校验令牌。
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeTimers from "node:timers";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  filterHubRelayHeaders,
  HUB_RELAY_BODY_MAX_BYTES,
  HUB_RELAY_TIMEOUT_MS,
  hubRelayCloseCode,
  isHubThreadSnapshotPath,
  type HubNodeBinaryHeader,
  type HubNodeFrame,
  type HubNodeServerBinaryHeader,
  type HubNodeServerFrame,
} from "@t3tools/contracts";

type RelayInput = Extract<HubNodeServerFrame, { type: `relay.${string}` }>;
type RelayOutput = Extract<HubNodeFrame, { type: `relay.${string}` }>;
export type ClubHubRelayBinarySend = (
  header: HubNodeBinaryHeader,
  payload: Uint8Array,
) => boolean | void;

const RELAY_HTTP_STREAM_CHUNK_BYTES = 256 * 1024;
const CLUB_RELAY_INTERNAL_AUTH_HEADER = "x-club-relay-auth";
const CLUB_RELAY_PUBLIC_BASE_HEADER = "x-club-relay-public-base";
const clubRelayInternalSecret = NodeCrypto.randomBytes(24).toString("base64url");

export function resolveClubHubRelayDpopUrl(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  requestPath: string,
): URL | undefined {
  const auth = headers[CLUB_RELAY_INTERNAL_AUTH_HEADER];
  const publicBase = headers[CLUB_RELAY_PUBLIC_BASE_HEADER];
  if (
    typeof auth !== "string" ||
    typeof publicBase !== "string" ||
    auth.length !== clubRelayInternalSecret.length ||
    !NodeCrypto.timingSafeEqual(Buffer.from(auth), Buffer.from(clubRelayInternalSecret))
  ) {
    return undefined;
  }
  try {
    const base = new URL(publicBase);
    if (base.protocol !== "http:" && base.protocol !== "https:") return undefined;
    const parsed = new URL(
      requestPath.startsWith("/") ? `.${requestPath}` : requestPath,
      "http://relay.invalid",
    );
    const resolved = new URL(base.origin);
    const prefix = base.pathname.replace(/\/+$/, "");
    resolved.pathname = `${prefix}${parsed.pathname}`;
    return resolved;
  } catch {
    return undefined;
  }
}

function shouldStreamHttpResponse(response: NodeHttp.IncomingMessage): boolean {
  const status = response.statusCode ?? 502;
  if (status === 204 || status === 304) return false;
  const contentType =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    contentType === "multipart/x-mixed-replace" ||
    contentType === "text/event-stream" ||
    contentType === "application/octet-stream" ||
    contentType.startsWith("video/") ||
    contentType.startsWith("audio/")
  ) {
    return true;
  }
  const hasContentLength = response.headers["content-length"] !== undefined;
  const transferEncoding = response.headers["transfer-encoding"]?.toLowerCase() ?? "";
  return !hasContentLength && transferEncoding.includes("chunked");
}

interface ActiveHttpRequest {
  readonly upstream: NodeHttp.ClientRequest;
  response?: NodeHttp.IncomingMessage | undefined;
  timer?: NodeJS.Timeout | undefined;
  streaming: boolean;
  awaiting?: { offset: number; resume: () => void };
}

export function makeClubHubRelay(
  port: number,
  relayBaseUrl: URL,
  send: (frame: RelayOutput) => boolean | void,
  sendBinary?: ClubHubRelayBinarySend,
) {
  let binaryMode = false;
  const requests = new Map<string, ActiveHttpRequest>();
  const canceledRequests = new Set<string>();
  const canceledStreams = new Set<string>();
  const streams = new Map<string, NodeWS.WebSocket>();
  const recordCanceled = (set: Set<string>, key: string) => {
    set.add(key);
    if (set.size > 1024) {
      const oldest = set.values().next();
      if (!oldest.done) set.delete(oldest.value);
    }
  };
  const headers = (input: {
    readonly headers: Readonly<Record<string, string | ReadonlyArray<string>>>;
  }) => {
    const excluded = Object.keys(input.headers).filter((name) =>
      name.toLowerCase().startsWith("x-club-relay"),
    );
    return {
      ...filterHubRelayHeaders(input.headers, excluded),
      "x-club-relay": "1",
      [CLUB_RELAY_INTERNAL_AUTH_HEADER]: clubRelayInternalSecret,
      [CLUB_RELAY_PUBLIC_BASE_HEADER]: relayBaseUrl.href,
      "x-forwarded-host": relayBaseUrl.host,
      "x-forwarded-proto": relayBaseUrl.protocol.slice(0, -1),
    };
  };

  function cleanupRequest(id: string): ActiveHttpRequest | undefined {
    const entry = requests.get(id);
    if (!entry) return undefined;
    requests.delete(id);
    entry.awaiting?.resume();
    if (entry.timer !== undefined) {
      NodeTimers.clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    return entry;
  }

  function sendHttpResponse(
    id: string,
    status: number,
    responseHeaders: Record<string, string | string[]>,
    payload: Buffer,
  ) {
    if (binaryMode && sendBinary) {
      return sendBinary(
        { type: "relay.http.response", id, status, headers: responseHeaders },
        payload,
      );
    }
    return send({
      type: "relay.http.response",
      id,
      status,
      headers: responseHeaders,
      body: payload.toString("base64"),
    });
  }

  function sendHttpChunk(id: string, slice: Uint8Array, ackAt?: number) {
    if (binaryMode && sendBinary) {
      return sendBinary(
        { type: "relay.http.chunk", id, ...(ackAt !== undefined ? { ackAt } : {}) },
        slice,
      );
    }
    const buf = Buffer.isBuffer(slice)
      ? slice
      : Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength);
    return send({
      type: "relay.http.chunk",
      id,
      body: buf.toString("base64"),
      ...(ackAt !== undefined ? { ackAt } : {}),
    });
  }

  function sendWsData(streamId: string, binary: boolean, body: Buffer) {
    if (binaryMode && sendBinary) {
      return sendBinary({ type: "relay.ws.data", streamId, binary }, body);
    }
    return send({ type: "relay.ws.data", streamId, binary, body: body.toString("base64") });
  }

  function request(
    input: Omit<Extract<RelayInput, { type: "relay.http.request" }>, "body">,
    body: Buffer,
  ) {
    const { id, method, path } = input;
    const fail = (status: number) =>
      send({ type: "relay.http.response", id, status, headers: {}, body: "" });
    if (body.length > HUB_RELAY_BODY_MAX_BYTES) return fail(413);
    if (requests.has(id)) return;
    let upstream: NodeHttp.ClientRequest;
    try {
      upstream = NodeHttp.request({
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...headers(input),
          ...(body.length > 0 ? { "content-length": body.length } : {}),
        },
      });
    } catch {
      return fail(502);
    }
    const entry: ActiveHttpRequest = { upstream, streaming: false };
    requests.set(id, entry);
    const failed = (status: number) => {
      const removed = cleanupRequest(id);
      if (!removed) return;
      if (removed.streaming) {
        send({ type: "relay.http.end", id, aborted: true });
      } else {
        fail(status);
      }
      removed.response?.destroy();
      removed.upstream.destroy();
    };
    const armTimeout = () => {
      if (entry.timer !== undefined) NodeTimers.clearTimeout(entry.timer);
      // @effect-diagnostics-next-line globalTimers:off -- 生命周期由原生 HTTP 中继连接回调管理。
      entry.timer = NodeTimers.setTimeout(() => failed(504), HUB_RELAY_TIMEOUT_MS);
    };
    armTimeout();
    upstream.on("error", () => failed(502));
    upstream.once("upgrade", (_response, socket) => {
      socket.destroy();
      failed(502);
    });
    upstream.once("response", (response) => {
      entry.response = response;
      const history = method === "GET" && isHubThreadSnapshotPath(path);
      if (
        input.stream === true &&
        (!history || input.acknowledgeChunks) &&
        shouldStreamHttpResponse(response)
      ) {
        entry.streaming = true;
        if (entry.timer !== undefined) {
          NodeTimers.clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        send({
          type: "relay.http.head",
          id,
          status: response.statusCode ?? 502,
          headers: filterHubRelayHeaders(response.headers),
        });
        response.on("error", () => failed(502));
        if (history && input.acknowledgeChunks) {
          // A window stays below both Hub queues. Stop reading the HTTP source until the
          // consumer's socket has flushed the last slice of that window.
          const sendHistory = async () => {
            let offset = 0;
            let windowStart = 0;
            let frames = 0;
            for await (const chunk of response) {
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              for (let start = 0; start < data.length; start += RELAY_HTTP_STREAM_CHUNK_BYTES) {
                if (!requests.has(id)) return;
                const slice = data.subarray(start, start + RELAY_HTTP_STREAM_CHUNK_BYTES);
                offset += slice.length;
                frames++;
                const wait =
                  frames >= 32 || offset - windowStart >= 512 * 1024
                    ? Promise.withResolvers<void>()
                    : undefined;
                if (wait) entry.awaiting = { offset, resume: wait.resolve };
                if (sendHttpChunk(id, slice, wait ? offset : undefined) === false) {
                  failed(502);
                  return;
                }
                if (wait) {
                  await wait.promise;
                  windowStart = offset;
                  frames = 0;
                }
              }
            }
            if (cleanupRequest(id)) send({ type: "relay.http.end", id });
          };
          void sendHistory().catch(() => failed(502));
          return;
        }
        response.on("data", (chunk: Buffer) => {
          if (!requests.has(id) || chunk.length === 0) return;
          for (let offset = 0; offset < chunk.length; offset += RELAY_HTTP_STREAM_CHUNK_BYTES) {
            const slice = chunk.subarray(
              offset,
              Math.min(offset + RELAY_HTTP_STREAM_CHUNK_BYTES, chunk.length),
            );
            if (sendHttpChunk(id, slice) === false) {
              failed(502);
              return;
            }
          }
        });
        response.once("end", () => {
          if (!cleanupRequest(id)) return;
          send({ type: "relay.http.end", id });
        });
        response.once("close", () => {
          if (response.complete) return;
          if (!cleanupRequest(id)) return;
          send({ type: "relay.http.end", id, aborted: true });
        });
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", () => failed(502));
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HUB_RELAY_BODY_MAX_BYTES) {
          failed(502);
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => {
        if (!cleanupRequest(id)) return;
        sendHttpResponse(
          id,
          response.statusCode ?? 502,
          filterHubRelayHeaders(response.headers),
          Buffer.concat(chunks, size),
        );
      });
    });
    upstream.end(body);
  }

  function deliverWsBytes(streamId: string, binary: boolean, bytes: Buffer) {
    const socket = streams.get(streamId);
    if (socket?.readyState !== NodeWS.WebSocket.OPEN) return;
    if (
      bytes.length > HUB_RELAY_BODY_MAX_BYTES ||
      socket.bufferedAmount > HUB_RELAY_BODY_MAX_BYTES
    ) {
      socket.close(1009);
      return;
    }
    socket.send(bytes, { binary });
  }

  function open(input: Extract<RelayInput, { type: "relay.ws.open" }>) {
    const { streamId, path, protocols } = input;
    if (streams.has(streamId)) return;
    let socket: NodeWS.WebSocket;
    try {
      socket = new NodeWS.WebSocket(`ws://127.0.0.1:${port}${path}`, [...protocols], {
        headers: headers(input),
        handshakeTimeout: HUB_RELAY_TIMEOUT_MS,
        maxPayload: HUB_RELAY_BODY_MAX_BYTES,
      });
    } catch {
      send({ type: "relay.ws.close", streamId, status: 400 });
      return;
    }
    streams.set(streamId, socket);
    socket.once("open", () => {
      send({ type: "relay.ws.opened", streamId, protocol: socket.protocol });
    });
    socket.once("unexpected-response", (request, response) => {
      const status = response.statusCode ?? 502;
      if (streams.delete(streamId)) {
        send({
          type: "relay.ws.close",
          streamId,
          status: status >= 400 && status <= 599 ? status : 502,
        });
      }
      request.destroy();
      socket.terminate();
    });
    socket.on("message", (data, binary) => {
      const body = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      sendWsData(streamId, binary, body);
    });
    socket.on("error", () => socket.terminate());
    socket.once("close", (code, reason) => {
      if (!streams.delete(streamId)) return;
      const closeCode = hubRelayCloseCode(code);
      send({
        type: "relay.ws.close",
        streamId,
        ...(closeCode === undefined ? {} : { code: closeCode }),
        reason: reason.toString(),
      });
    });
  }

  return {
    setBinaryMode(enabled: boolean) {
      binaryMode = enabled && sendBinary !== undefined;
    },
    isStreamCanceled(streamId: string) {
      return canceledStreams.has(streamId);
    },
    isHttpRequestCanceled(id: string) {
      return canceledRequests.has(id);
    },
    receive(input: RelayInput) {
      switch (input.type) {
        case "relay.http.request":
          canceledRequests.delete(input.id);
          request(input, Buffer.from(input.body, "base64"));
          break;
        case "relay.http.ack": {
          const entry = requests.get(input.id);
          if (entry?.awaiting?.offset === input.offset) {
            entry.awaiting.resume();
            delete entry.awaiting;
          }
          break;
        }
        case "relay.http.cancel": {
          recordCanceled(canceledRequests, input.id);
          const entry = cleanupRequest(input.id);
          entry?.response?.destroy();
          entry?.upstream.destroy();
          break;
        }
        case "relay.ws.open":
          canceledStreams.delete(input.streamId);
          open(input);
          break;
        case "relay.ws.data": {
          deliverWsBytes(input.streamId, input.binary, Buffer.from(input.body, "base64"));
          break;
        }
        case "relay.ws.close": {
          recordCanceled(canceledStreams, input.streamId);
          const socket = streams.get(input.streamId);
          streams.delete(input.streamId);
          if (socket?.readyState === NodeWS.WebSocket.CONNECTING) {
            socket.terminate();
          } else {
            const reason =
              input.reason && Buffer.byteLength(input.reason) <= 123 ? input.reason : undefined;
            socket?.close(hubRelayCloseCode(input.code), reason);
          }
          break;
        }
      }
    },
    receiveBinary(header: HubNodeServerBinaryHeader, payload: Buffer) {
      if (header.type === "relay.http.request") {
        canceledRequests.delete(header.id);
        request(header, payload);
      } else {
        deliverWsBytes(header.streamId, header.binary, payload);
      }
    },
    close() {
      const sockets = [...streams.values()];
      const httpRequests = [...requests.values()];
      streams.clear();
      requests.clear();
      for (const socket of sockets) socket.terminate();
      for (const entry of httpRequests) {
        entry.awaiting?.resume();
        if (entry.timer !== undefined) NodeTimers.clearTimeout(entry.timer);
        entry.response?.destroy();
        entry.upstream.destroy();
      }
    },
  };
}
