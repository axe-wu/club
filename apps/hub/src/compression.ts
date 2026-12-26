// @effect-diagnostics nodeBuiltinImport:off -- 使用 Node 内置 zlib 进行无依赖 HTTP 响应压缩。
import type * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

export type HttpEncoding = "br" | "gzip" | null;
export type HttpEncodingPreference = {
  readonly encoding: HttpEncoding;
  readonly identityAcceptable: boolean;
};
export type CompressedPayload = {
  readonly data: Buffer;
  readonly encoding: HttpEncoding;
  readonly skippedDueToBackpressure?: boolean;
};

const QUALITY = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?|\.\d{1,3})$/;
const SYNC_COMPRESS_MAX_BYTES = 64 * 1024;
const MAX_CONCURRENT_ASYNC_COMPRESS = 4;
const MAX_QUEUED_FORCED_JOBS = 16;
const MAX_QUEUED_FORCED_BYTES = 16 * 1024 * 1024;
let activeAsyncCompressions = 0;
let queuedForcedBytes = 0;
let reservedForcedSlots = 0;
type ForcedWaiter = {
  readonly bytes: number;
  readonly reserved: boolean;
  readonly grant: () => void;
  cancelled: boolean;
};
const pendingForcedCompressions: ForcedWaiter[] = [];

export function getCompressionStats() {
  return {
    active: activeAsyncCompressions,
    queued: pendingForcedCompressions.length,
    queuedBytes: queuedForcedBytes,
    reservedSlots: reservedForcedSlots,
  };
}

export function isForcedCompressionOverloaded(): boolean {
  return (
    activeAsyncCompressions >= MAX_CONCURRENT_ASYNC_COMPRESS &&
    (pendingForcedCompressions.length >= MAX_QUEUED_FORCED_JOBS ||
      queuedForcedBytes >= MAX_QUEUED_FORCED_BYTES)
  );
}

export function reserveForcedCompressionSlot(): (() => void) | null {
  if (reservedForcedSlots >= MAX_QUEUED_FORCED_JOBS) return null;
  reservedForcedSlots += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservedForcedSlots -= 1;
  };
}

const acquireAsyncCompressionSlot = async (
  force: boolean,
  bytes: number,
  reserved: boolean,
  signal?: AbortSignal,
): Promise<"granted" | "saturated" | "aborted"> => {
  if (signal?.aborted) return "aborted";
  if (activeAsyncCompressions < MAX_CONCURRENT_ASYNC_COMPRESS) {
    activeAsyncCompressions += 1;
    return "granted";
  }
  if (!force) return "saturated";
  if (
    !reserved &&
    (pendingForcedCompressions.length >= MAX_QUEUED_FORCED_JOBS ||
      queuedForcedBytes + bytes > MAX_QUEUED_FORCED_BYTES)
  ) {
    return "saturated";
  }
  return new Promise<"granted" | "aborted">((resolve) => {
    const waiter: ForcedWaiter = {
      bytes,
      reserved,
      cancelled: false,
      grant: () => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        resolve("granted");
      },
    };
    const onAbort = signal
      ? () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          const idx = pendingForcedCompressions.indexOf(waiter);
          if (idx !== -1) {
            pendingForcedCompressions.splice(idx, 1);
            queuedForcedBytes -= waiter.bytes;
          }
          resolve("aborted");
        }
      : null;
    if (signal && onAbort) signal.addEventListener("abort", onAbort, { once: true });
    queuedForcedBytes += waiter.bytes;
    pendingForcedCompressions.push(waiter);
  });
};

const releaseAsyncCompressionSlot = (): void => {
  while (pendingForcedCompressions.length > 0) {
    const next = pendingForcedCompressions.shift()!;
    queuedForcedBytes -= next.bytes;
    if (!next.cancelled) {
      next.grant();
      return;
    }
  }
  activeAsyncCompressions -= 1;
};

export function negotiateHttpEncodingPreference(
  acceptEncoding: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): HttpEncodingPreference {
  if (!acceptEncoding) {
    return { encoding: null, identityAcceptable: true };
  }
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  const weights = new Map<string, number>();
  for (const item of header.toLowerCase().split(",")) {
    const parts = item.split(";").map((part) => part.trim());
    const rawName = parts[0];
    if (!rawName) continue;
    const name = rawName === "x-gzip" ? "gzip" : rawName;
    const qParam = parts.slice(1).find((param) => /^q\s*=/.test(param));
    const q = qParam === undefined ? 1 : Number(QUALITY.exec(qParam)?.[1] ?? 0);
    const prev = weights.get(name);
    weights.set(name, prev === undefined ? q : Math.max(prev, q));
  }
  const wildcard = weights.get("*") ?? 0;
  const br = weights.get("br") ?? wildcard;
  const gzip = weights.get("gzip") ?? wildcard;
  // RFC 9110 §12.5.3: omitted identity is acceptable as fallback unless `*` excludes it.
  const hasIdentity = weights.has("identity");
  const hasWildcard = weights.has("*");
  const identityAcceptable = hasIdentity
    ? weights.get("identity")! > 0
    : hasWildcard
      ? wildcard > 0
      : true;
  if (env.HUB_HTTP_COMPRESSION === "0") {
    return { encoding: null, identityAcceptable };
  }
  const identityRank = hasIdentity ? weights.get("identity")! : hasWildcard ? wildcard : 0;
  if (Math.max(br, gzip) < identityRank) {
    return { encoding: null, identityAcceptable };
  }
  if (br > 0 && br >= gzip) return { encoding: "br", identityAcceptable };
  return { encoding: gzip > 0 ? "gzip" : null, identityAcceptable };
}

export function negotiateHttpEncoding(
  acceptEncoding: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): HttpEncoding {
  return negotiateHttpEncodingPreference(acceptEncoding, env).encoding;
}

export function compressBuffer(
  body: Buffer,
  encoding: HttpEncoding,
  options?: {
    readonly minBytes?: number;
    readonly brotliQuality?: number;
    readonly gzipLevel?: number;
    readonly force?: boolean;
  },
): CompressedPayload {
  const force = options?.force === true;
  const minBytes = force ? 0 : (options?.minBytes ?? 1024);
  if (!encoding || body.byteLength < minBytes) return { data: body, encoding: null };
  const compressed =
    encoding === "br"
      ? NodeZlib.brotliCompressSync(body, {
          params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: options?.brotliQuality ?? 4 },
        })
      : NodeZlib.gzipSync(body, { level: options?.gzipLevel ?? 4 });
  return force || compressed.byteLength < body.byteLength
    ? { data: compressed, encoding }
    : { data: body, encoding: null };
}

export async function compressBufferAsync(
  body: Buffer,
  encoding: HttpEncoding,
  options?: {
    readonly minBytes?: number;
    readonly brotliQuality?: number;
    readonly gzipLevel?: number;
    readonly force?: boolean;
    readonly reserved?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<CompressedPayload> {
  const force = options?.force === true;
  const minBytes = force ? 0 : (options?.minBytes ?? 1024);
  if (!encoding || body.byteLength < minBytes) {
    return { data: body, encoding: null };
  }
  if (body.byteLength <= SYNC_COMPRESS_MAX_BYTES) {
    return compressBuffer(body, encoding, options);
  }
  const slot = await acquireAsyncCompressionSlot(
    force,
    body.byteLength,
    options?.reserved === true,
    options?.signal,
  );
  if (slot !== "granted") {
    return { data: body, encoding: null, skippedDueToBackpressure: true };
  }
  try {
    const compressed = await new Promise<Buffer>((resolve, reject) => {
      const done = (error: Error | null, result: Buffer) => {
        if (error) reject(error);
        else resolve(result);
      };
      if (encoding === "br") {
        NodeZlib.brotliCompress(
          body,
          { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: options?.brotliQuality ?? 4 } },
          done,
        );
      } else {
        NodeZlib.gzip(body, { level: options?.gzipLevel ?? 4 }, done);
      }
    });
    return force || compressed.byteLength < body.byteLength
      ? { data: compressed, encoding }
      : { data: body, encoding: null };
  } finally {
    releaseAsyncCompressionSlot();
  }
}

export function appendVaryAcceptEncoding(response: NodeHttp.ServerResponse): string {
  const current = response.getHeader("vary");
  const values = (
    Array.isArray(current) ? current.join(",") : current !== undefined ? String(current) : ""
  )
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!values.some((part) => part.toLowerCase() === "accept-encoding")) {
    values.push("Accept-Encoding");
  }
  return values.join(", ");
}

const trimOws = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, "");

export function etagMatches(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = trimOws(headerValue);
  if (trimmed === "*") return true;
  const normalizeWeak = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag);
  const target = normalizeWeak(trimOws(etag));
  // RFC 9110 §8.8.3: opaque-tag allows literal backslashes (no escaping); validate trailing delimiter.
  let i = 0;
  while (i < trimmed.length) {
    while (
      i < trimmed.length &&
      (trimmed[i] === " " || trimmed[i] === "\t" || trimmed[i] === ",")
    ) {
      i += 1;
    }
    if (i >= trimmed.length) break;
    const start = i;
    if (trimmed.startsWith('W/"', i)) i += 2;
    if (trimmed[i] === '"') {
      i += 1;
      while (i < trimmed.length && trimmed[i] !== '"') i += 1;
      if (i >= trimmed.length) return false;
      i += 1;
      const candidate = trimmed.slice(start, i);
      while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i += 1;
      if (i < trimmed.length && trimmed[i] !== ",") {
        while (i < trimmed.length && trimmed[i] !== ",") i += 1;
        continue;
      }
      if (normalizeWeak(candidate) === target) return true;
    } else {
      while (i < trimmed.length && trimmed[i] !== ",") i += 1;
    }
  }
  return false;
}

export async function sendJsonResponse(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  body: string,
  statusCode?: number,
  options?: { readonly reservedForced?: boolean },
): Promise<void> {
  if (response.destroyed || response.writableEnded) return;
  const preference = negotiateHttpEncodingPreference(request.headers["accept-encoding"]);
  const vary = appendVaryAcceptEncoding(response);
  if (!preference.identityAcceptable && !preference.encoding) {
    response.removeHeader("content-type");
    response.writeHead(406, { "cache-control": "no-store", vary, "content-length": "0" });
    response.end();
    return;
  }
  const raw = Buffer.from(body, "utf8");
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.once("close", onClose);
  let payload: CompressedPayload;
  try {
    payload = await compressBufferAsync(raw, preference.encoding, {
      minBytes: 1024,
      brotliQuality: 4,
      gzipLevel: 4,
      force: !preference.identityAcceptable,
      reserved: options?.reservedForced === true,
      signal: controller.signal,
    });
  } finally {
    response.removeListener("close", onClose);
  }
  if (response.destroyed || response.writableEnded || controller.signal.aborted) return;
  if (!preference.identityAcceptable && payload.encoding === null) {
    response.removeHeader("content-type");
    response.writeHead(503, {
      "cache-control": "no-store",
      "retry-after": "1",
      vary,
      "content-length": "0",
    });
    response.end();
    return;
  }
  if (statusCode !== undefined) {
    response.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": String(payload.data.byteLength),
      vary,
      ...(payload.encoding ? { "content-encoding": payload.encoding } : {}),
    });
  } else {
    response.setHeader("content-length", String(payload.data.byteLength));
    response.setHeader("vary", vary);
    if (payload.encoding) response.setHeader("content-encoding", payload.encoding);
  }
  response.end(payload.data);
}
