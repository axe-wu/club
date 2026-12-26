// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- 使用 Node 原生常量时间比较与进程指标采集。
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";

const DURATION_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000] as const;

export interface HubMetricsSnapshot {
  readonly sessionCache?: {
    readonly entries: number;
    readonly hits: number;
    readonly misses: number;
  };
  readonly compression?: {
    readonly active: number;
    readonly queued: number;
    readonly queuedBytes: number;
    readonly reservedSlots: number;
  };
  readonly ws?: {
    readonly clients: number;
    readonly nodes: number;
    readonly relays: number;
  };
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1"
  );
}

/** 默认 fail-closed：未配置 HUB_METRICS_TOKEN 且未显式允许 loopback 时一律拒绝，防止公网入口泄露内部指标。 */
export function isMetricsRequestAuthorized(
  request: NodeHttp.IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const token = env.HUB_METRICS_TOKEN?.trim();
  if (token) {
    const auth = request.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ")) {
      const provided = Buffer.from(auth.slice(7).trim(), "utf8");
      const expected = Buffer.from(token, "utf8");
      if (
        provided.byteLength === expected.byteLength &&
        NodeCrypto.timingSafeEqual(provided, expected)
      ) {
        return true;
      }
    }
    return false;
  }
  // HUB_METRICS_ALLOW_LOOPBACK 仅适用于无本地反向代理的直连采集场景；
  // 若请求携带转发头（经反向代理透传），一律拒绝并要求改用 HUB_METRICS_TOKEN。
  if (env.HUB_METRICS_ALLOW_LOOPBACK !== "1") return false;
  if (
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers["x-real-ip"] !== undefined ||
    request.headers.forwarded !== undefined
  ) {
    return false;
  }
  return isLoopbackAddress(request.socket.remoteAddress);
}

export function createHubMetrics() {
  const requestsByClass = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 };
  const bucketCounts = new Array<number>(DURATION_BUCKETS_MS.length).fill(0);
  let durationCount = 0;
  let durationSumMs = 0;

  return {
    recordHttpRequest(statusCode: number, durationMs: number): void {
      if (statusCode >= 200 && statusCode < 300) requestsByClass["2xx"] += 1;
      else if (statusCode >= 300 && statusCode < 400) requestsByClass["3xx"] += 1;
      else if (statusCode >= 400 && statusCode < 500) requestsByClass["4xx"] += 1;
      else if (statusCode >= 500 && statusCode < 600) requestsByClass["5xx"] += 1;
      else requestsByClass.other += 1;
      const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
      durationCount += 1;
      durationSumMs += safeDuration;
      for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
        if (safeDuration <= DURATION_BUCKETS_MS[i]!) bucketCounts[i]! += 1;
      }
    },
    render(snapshot: HubMetricsSnapshot): string {
      const mem = process.memoryUsage();
      const lines: string[] = [
        "# HELP process_resident_memory_bytes Resident memory size in bytes.",
        "# TYPE process_resident_memory_bytes gauge",
        `process_resident_memory_bytes ${mem.rss}`,
        "# HELP nodejs_heap_used_bytes Process heap used in bytes.",
        "# TYPE nodejs_heap_used_bytes gauge",
        `nodejs_heap_used_bytes ${mem.heapUsed}`,
        "# HELP nodejs_heap_total_bytes Process heap total in bytes.",
        "# TYPE nodejs_heap_total_bytes gauge",
        `nodejs_heap_total_bytes ${mem.heapTotal}`,
        "# HELP process_uptime_seconds Process uptime in seconds.",
        "# TYPE process_uptime_seconds gauge",
        `process_uptime_seconds ${process.uptime().toFixed(3)}`,
        "# HELP hub_http_requests_total Total HTTP requests handled by Hub.",
        "# TYPE hub_http_requests_total counter",
      ];
      for (const [statusClass, count] of Object.entries(requestsByClass)) {
        lines.push(`hub_http_requests_total{status_class="${statusClass}"} ${count}`);
      }
      lines.push(
        "# HELP hub_http_request_duration_ms HTTP request duration in milliseconds.",
        "# TYPE hub_http_request_duration_ms histogram",
      );
      for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
        lines.push(
          `hub_http_request_duration_ms_bucket{le="${DURATION_BUCKETS_MS[i]}"} ${bucketCounts[i]}`,
        );
      }
      lines.push(
        `hub_http_request_duration_ms_bucket{le="+Inf"} ${durationCount}`,
        `hub_http_request_duration_ms_sum ${durationSumMs.toFixed(3)}`,
        `hub_http_request_duration_ms_count ${durationCount}`,
      );
      if (snapshot.sessionCache) {
        lines.push(
          "# HELP hub_session_cache_entries Active opaque session cache entries.",
          "# TYPE hub_session_cache_entries gauge",
          `hub_session_cache_entries ${snapshot.sessionCache.entries}`,
          "# HELP hub_session_cache_hits_total Opaque session cache hits.",
          "# TYPE hub_session_cache_hits_total counter",
          `hub_session_cache_hits_total ${snapshot.sessionCache.hits}`,
          "# HELP hub_session_cache_misses_total Opaque session cache misses.",
          "# TYPE hub_session_cache_misses_total counter",
          `hub_session_cache_misses_total ${snapshot.sessionCache.misses}`,
        );
      }
      if (snapshot.compression) {
        lines.push(
          "# HELP hub_compression_active Active async zlib compression jobs.",
          "# TYPE hub_compression_active gauge",
          `hub_compression_active ${snapshot.compression.active}`,
          "# HELP hub_compression_queued Queued forced compression jobs.",
          "# TYPE hub_compression_queued gauge",
          `hub_compression_queued ${snapshot.compression.queued}`,
          "# HELP hub_compression_queued_bytes Queued forced compression input bytes.",
          "# TYPE hub_compression_queued_bytes gauge",
          `hub_compression_queued_bytes ${snapshot.compression.queuedBytes}`,
          "# HELP hub_compression_reserved_slots Reserved forced mutation compression slots.",
          "# TYPE hub_compression_reserved_slots gauge",
          `hub_compression_reserved_slots ${snapshot.compression.reservedSlots}`,
        );
      }
      if (snapshot.ws) {
        lines.push(
          "# HELP hub_ws_connections Active WebSocket connections by role.",
          "# TYPE hub_ws_connections gauge",
          `hub_ws_connections{role="client"} ${snapshot.ws.clients}`,
          `hub_ws_connections{role="node"} ${snapshot.ws.nodes}`,
          `hub_ws_connections{role="relay"} ${snapshot.ws.relays}`,
        );
      }
      return `${lines.join("\n")}\n`;
    },
  };
}
