// @effect-diagnostics nodeBuiltinImport:off -- 校验头像缓存文件监听与 zlib 压缩解压往返。
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";

const fault = vi.hoisted(() => ({
  readFileError: null as NodeJS.ErrnoException | null,
  waitForSecondStat: null as (() => void) | null,
  releaseReadFile: null as (() => void) | null,
  statCount: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const result = await actual.stat(...args);
      if (fault.waitForSecondStat) {
        fault.statCount += 1;
        if (fault.statCount === 2) {
          const release = fault.releaseReadFile;
          fault.releaseReadFile = null;
          fault.waitForSecondStat = null;
          release?.();
        }
      }
      return result;
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fault.readFileError) {
        const error = fault.readFileError;
        fault.readFileError = null;
        if (fault.waitForSecondStat) {
          await new Promise<void>((resolve) => {
            fault.releaseReadFile = resolve;
          });
        }
        throw error;
      }
      return actual.readFile(...args);
    },
  };
});

import * as NodeFSP from "node:fs/promises";
import { clearBuiltinAvatarCacheForTest, readBuiltinAvatarAsset } from "./avatars.ts";
import {
  compressBuffer,
  etagMatches,
  negotiateHttpEncoding,
  negotiateHttpEncodingPreference,
} from "./compression.ts";
import { createHubMetrics, isMetricsRequestAuthorized } from "./metrics.ts";
import { makeSessionAuth } from "./sessionAuth.ts";
import { HubError, type HubStore } from "./store.ts";
import { makeStreamFanout } from "./streamFanout.ts";

describe("Hub HTTP compression, avatar cache, and stream fanout invariants", () => {
  it("negotiates br/gzip safely with rollback switch and compresses payloads >= 1 KiB", () => {
    const prevCompression = process.env.HUB_HTTP_COMPRESSION;
    delete process.env.HUB_HTTP_COMPRESSION;
    try {
      expect(negotiateHttpEncoding(undefined)).toBeNull();
      expect(negotiateHttpEncoding("gzip, br")).toBe("br");
      expect(negotiateHttpEncoding("x-gzip")).toBe("gzip");
      expect(negotiateHttpEncoding("br;level=4;q=0.9, gzip;q=0.5")).toBe("br");
      expect(negotiateHttpEncoding("br;q=0.5, gzip;q=0.5, *")).toBeNull();
      expect(negotiateHttpEncoding("gzip, br", { HUB_HTTP_COMPRESSION: "0" })).toBeNull();

      const small = Buffer.alloc(512, "a");
      expect(compressBuffer(small, "br").encoding).toBeNull();
      const large = Buffer.alloc(4096, "a");
      const br = compressBuffer(large, "br");
      expect(br.encoding).toBe("br");
      expect(NodeZlib.brotliDecompressSync(br.data)).toEqual(large);
      expect(etagMatches('W/"1-2-br", "other"', 'W/"1-2-br"')).toBe(true);
      expect(etagMatches('"1-2-br"', 'W/"1-2-br"')).toBe(true);
      expect(etagMatches('W/"1-2-br"', '"1-2-br"')).toBe(true);
      expect(etagMatches('W/""', '""')).toBe(true);
      expect(etagMatches('"x,*,y"', '"abc"')).toBe(false);
      expect(etagMatches('"x,W/\\"abc\\",y"', '"abc"')).toBe(false);
      expect(etagMatches('"abc"garbage', '"abc"')).toBe(false);
      expect(etagMatches('"x""abc"', '"abc"')).toBe(false);
      expect(etagMatches('"x\\", "abc"', '"abc"')).toBe(true);
      expect(etagMatches('"abc"\u00a0', '"abc"')).toBe(false);
      expect(etagMatches('"different"', 'W/"1-2-br"')).toBe(false);
      expect(negotiateHttpEncodingPreference("gzip, identity;q=0")).toEqual({
        encoding: "gzip",
        identityAcceptable: false,
      });
      expect(negotiateHttpEncodingPreference("identity;q=0, *;q=0")).toEqual({
        encoding: null,
        identityAcceptable: false,
      });
      expect(negotiateHttpEncodingPreference("br;q=0, gzip;q=0")).toEqual({
        encoding: null,
        identityAcceptable: true,
      });
      expect(
        negotiateHttpEncodingPreference("identity;q=0, *;q=0", { HUB_HTTP_COMPRESSION: "0" }),
      ).toEqual({
        encoding: null,
        identityAcceptable: false,
      });
      expect(compressBuffer(small, "gzip", { force: true }).encoding).toBe("gzip");
    } finally {
      if (prevCompression === undefined) delete process.env.HUB_HTTP_COMPRESSION;
      else process.env.HUB_HTTP_COMPRESSION = prevCompression;
    }
  });

  it("caches builtin avatar variants by encoding and keeps distinct ETags", async () => {
    const prevCompression = process.env.HUB_HTTP_COMPRESSION;
    delete process.env.HUB_HTTP_COMPRESSION;
    clearBuiltinAvatarCacheForTest();
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hub-avatar-cache-"));
    try {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"<circle r='1'/>".repeat(120)}</svg>`;
      await NodeFSP.writeFile(NodePath.join(dir, "test.svg"), svg);
      const [br1, br2] = await Promise.all([
        readBuiltinAvatarAsset(dir, "test.svg", "br"),
        readBuiltinAvatarAsset(dir, "test.svg", "br"),
      ]);
      const raw = await readBuiltinAvatarAsset(dir, "test.svg", null);
      expect(br1?.bytes).toBe(br2?.bytes);
      expect(br1?.encoding).toBe("br");
      expect(raw?.encoding).toBeNull();
      expect(br1?.etag).not.toBe(raw?.etag);
      expect(NodeZlib.brotliDecompressSync(br1!.bytes).toString("utf8")).toBe(svg);

      // Fault-inject ENOENT after both concurrent stats complete so both share one failing promise.
      clearBuiltinAvatarCacheForTest();
      fault.statCount = 0;
      fault.waitForSecondStat = () => {};
      fault.readFileError = Object.assign(new Error("gone"), { code: "ENOENT" });
      try {
        const missing = await Promise.all([
          readBuiltinAvatarAsset(dir, "test.svg", "br"),
          readBuiltinAvatarAsset(dir, "test.svg", "br"),
        ]);
        expect(missing).toEqual([null, null]);
      } finally {
        fault.readFileError = null;
        fault.waitForSecondStat = null;
        fault.releaseReadFile = null;
      }
      const recovered = await readBuiltinAvatarAsset(dir, "test.svg", "br");
      expect(recovered?.encoding).toBe("br");
    } finally {
      clearBuiltinAvatarCacheForTest();
      if (prevCompression === undefined) delete process.env.HUB_HTTP_COMPRESSION;
      else process.env.HUB_HTTP_COMPRESSION = prevCompression;
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces monotonic remainingMs cap and invalidation generation on opaque session cache", async () => {
    const prevCacheMs = process.env.HUB_SESSION_CACHE_MS;
    delete process.env.HUB_SESSION_CACHE_MS;
    try {
      let clock = 1_000_000;
      let dbCalls = 0;
      let remainingMs = 5_000;
      let revoked = false;
      let gate: Promise<void> | null = null;
      let onStart: (() => void) | null = null;

      const fakeStore = {
        authenticate: () => Promise.reject(new Error("unused")),
        authenticateSession: async () => {
          dbCalls += 1;
          const notify = onStart;
          onStart = null;
          notify?.();
          if (revoked || remainingMs <= 0) {
            throw new HubError({ code: "unauthorized", message: "expired" });
          }
          const pending = gate;
          gate = null;
          if (pending) await pending;
          return { userId: "u-1", sessionScope: "user", remainingMs };
        },
      } as unknown as HubStore;

      const makeAuth = () => {
        const auth = makeSessionAuth({
          store: fakeStore,
          run: (promise) => promise as never,
          now: () => clock,
        });
        auth.setSessionCacheReady(true);
        return auth;
      };

      // 1. Monotonic remainingMs cap: 5s remaining under 20s cache TTL must expire at 5s.
      const auth = makeAuth();
      expect(await auth.authenticateToken("tok-expiring")).toBe("u-1");
      expect(dbCalls).toBe(1);
      clock += 4_000;
      expect(await auth.authenticateToken("tok-expiring")).toBe("u-1");
      expect(dbCalls).toBe(1);
      clock += 1_500;
      remainingMs = 0;
      await expect(auth.authenticateToken("tok-expiring")).rejects.toThrow();
      expect(dbCalls).toBe(2);

      // 2. In-flight revocation race: pre-revocation lookup completing after invalidation must not fill cache.
      remainingMs = 60_000;
      let resolveGate!: () => void;
      gate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      let started = new Promise<void>((resolve) => {
        onStart = resolve;
      });
      const beforeRace = dbCalls;
      const inflight = auth.authenticateToken("tok-race");
      await started;
      revoked = true;
      auth.invalidateSessionHash("deadbeef");
      resolveGate();
      expect(await inflight).toBe("u-1");
      await expect(auth.authenticateToken("tok-race")).rejects.toThrow();
      expect(dbCalls).toBe(beforeRace + 2);

      // 3. Listener flap (true -> false -> true) during lookup also prevents cache fill.
      revoked = false;
      gate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      started = new Promise<void>((resolve) => {
        onStart = resolve;
      });
      const beforeFlap = dbCalls;
      const inflightFlap = auth.authenticateToken("tok-flap");
      await started;
      auth.setSessionCacheReady(false);
      revoked = true;
      auth.setSessionCacheReady(true);
      resolveGate();
      expect(await inflightFlap).toBe("u-1");
      await expect(auth.authenticateToken("tok-flap")).rejects.toThrow();
      expect(dbCalls).toBe(beforeFlap + 2);

      // 4. Slow lookup whose remainingMs elapses before completion is rejected immediately.
      revoked = false;
      remainingMs = 100;
      gate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      started = new Promise<void>((resolve) => {
        onStart = resolve;
      });
      const inflightEdge = auth.authenticateToken("tok-clock-edge");
      await started;
      clock += 200;
      resolveGate();
      await expect(inflightEdge).rejects.toThrow();
    } finally {
      if (prevCacheMs === undefined) delete process.env.HUB_SESSION_CACHE_MS;
      else process.env.HUB_SESSION_CACHE_MS = prevCacheMs;
    }
  });

  it("reassembles interleaved multi-part fanout frames without dropping or cross-corrupting", () => {
    const senderA = makeStreamFanout("shared-secret");
    const senderB = makeStreamFanout("shared-secret");
    const receiver = makeStreamFanout("shared-secret");
    const frameA = {
      type: "stream.delta" as const,
      roomId: "r-a",
      agentId: "a-1",
      runId: "run-a",
      delta: "A".repeat(12_000),
      done: false,
    };
    const frameB = {
      type: "stream.delta" as const,
      roomId: "r-b",
      agentId: "a-2",
      runId: "run-b",
      delta: "B".repeat(12_000),
      done: false,
    };
    const partsA = senderA.encode("r-a", frameA);
    const partsB = senderB.encode("r-b", frameB);
    expect(partsA.length).toBeGreaterThanOrEqual(3);
    expect(partsB.length).toBeGreaterThanOrEqual(3);
    // Interleave chunks from both senders across the full multi-part sequence.
    let gotA;
    let gotB;
    const maxLen = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < partsA.length) {
        const res = receiver.receive(partsA[i]!);
        if (res) gotA = res;
      }
      if (i < partsB.length) {
        const res = receiver.receive(partsB[i]!);
        if (res) gotB = res;
      }
    }
    expect(gotA?.roomId).toBe("r-a");
    expect(gotB?.roomId).toBe("r-b");

    // Feed every part except the last so omitting clear() would complete the frame.
    const partial = senderA.encode("r-a", frameA);
    for (let i = 0; i < partial.length - 1; i++) {
      expect(receiver.receive(partial[i]!)).toBeUndefined();
    }
    receiver.clear();
    expect(receiver.receive(partial[partial.length - 1]!)).toBeUndefined();
  });

  it("fails closed on /metrics auth and renders Prometheus metrics", () => {
    const req = (headers: Record<string, string>, remoteAddress = "10.0.0.2") =>
      ({ headers, socket: { remoteAddress } }) as unknown as import("node:http").IncomingMessage;
    expect(isMetricsRequestAuthorized(req({}, "127.0.0.1"), {})).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({}, "127.0.0.1"), { HUB_METRICS_ALLOW_LOOPBACK: "1" }),
    ).toBe(true);
    expect(
      isMetricsRequestAuthorized(req({ "x-forwarded-for": "203.0.113.5" }, "127.0.0.1"), {
        HUB_METRICS_ALLOW_LOOPBACK: "1",
      }),
    ).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({ forwarded: "for=203.0.113.5" }, "127.0.0.1"), {
        HUB_METRICS_ALLOW_LOOPBACK: "1",
      }),
    ).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({ "x-real-ip": "203.0.113.5" }, "127.0.0.1"), {
        HUB_METRICS_ALLOW_LOOPBACK: "1",
      }),
    ).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({}, "10.0.0.2"), { HUB_METRICS_ALLOW_LOOPBACK: "1" }),
    ).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({ authorization: "Bearer wrong" }, "127.0.0.1"), {
        HUB_METRICS_TOKEN: "secret-token",
        HUB_METRICS_ALLOW_LOOPBACK: "1",
      }),
    ).toBe(false);
    expect(
      isMetricsRequestAuthorized(req({ authorization: "Bearer secret-token" }, "10.0.0.2"), {
        HUB_METRICS_TOKEN: "secret-token",
      }),
    ).toBe(true);

    const metrics = createHubMetrics();
    metrics.recordHttpRequest(200, 4.2);
    metrics.recordHttpRequest(503, 120);
    const text = metrics.render({
      sessionCache: { entries: 3, hits: 10, misses: 2 },
      compression: { active: 1, queued: 0, queuedBytes: 0, reservedSlots: 0 },
      ws: { clients: 5, nodes: 2, relays: 1 },
    });
    expect(text).toContain('hub_http_requests_total{status_class="2xx"} 1');
    expect(text).toContain('hub_http_requests_total{status_class="5xx"} 1');
    expect(text).toContain("hub_session_cache_hits_total 10");
    expect(text).toContain('hub_ws_connections{role="client"} 5');
  });
});
