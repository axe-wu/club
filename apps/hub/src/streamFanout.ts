// @effect-diagnostics nodeBuiltinImport:off -- 数据库通知对所有连接可见，逐字输出需要认证加密。
import * as NodeCrypto from "node:crypto";
import { HUB_NODE_FRAME_MAX_BYTES, HubServerFrame } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { HubRealtimeNotice } from "./broker.ts";

// 跨实例转发的房间帧：流式片段、表情、审批和房间变化。新消息由触发器通知后各实例回查。
export type FanoutFrame = Extract<
  HubServerFrame,
  {
    type: "stream.delta" | "reaction.updated" | "approval.updated" | "room.updated";
  }
>;
type StreamNotice = Extract<HubRealtimeNotice, { type: "fanout" }>;

const FanoutEnvelope = Schema.Struct({ roomId: Schema.String, frame: HubServerFrame });
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(FanoutEnvelope));
const fanoutTypes = new Set<string>([
  "stream.delta",
  "reaction.updated",
  "approval.updated",
  "room.updated",
]);
// Base64 编码和通知 JSON 一并计入 PostgreSQL 的 8000 字节上限。
const partBytes = 5800;
const nonceBytes = 12;
const tagBytes = 16;
// 预留外层 {"roomId":"...","frame":...} 封装开销，保证合法的 128 MiB 节点帧可完整重组。
const envelopeOverheadBytes = 4096;
const maxSingleAssemblyBytes =
  HUB_NODE_FRAME_MAX_BYTES + envelopeOverheadBytes + nonceBytes + tagBytes;
const maxParts = Math.ceil(maxSingleAssemblyBytes / partBytes);

export function makeStreamFanout(peerToken: string) {
  const key = NodeCrypto.createHmac("sha256", peerToken).update("club-hub/stream.v1").digest();
  // 按消息 id 隔离分片重组缓冲，并限制总字节预算与存活时间，避免半途断开的帧长期驻留内存。
  // 没有 id 的旧版分片沿用 "legacy" 桶，单包帧直接跳过 Buffer.concat。
  type Assembly = { parts: Buffer[]; bytes: number; startedAtMs: number };
  const assemblies = new Map<string, Assembly>();
  const MAX_ASSEMBLIES = 64;
  const MAX_SINGLE_ASSEMBLY_BYTES = maxSingleAssemblyBytes;
  const MAX_ASSEMBLY_BYTES = MAX_SINGLE_ASSEMBLY_BYTES;
  const ASSEMBLY_TTL_MS = 30_000;
  let totalAssemblyBytes = 0;
  let nextSeq = 0;

  const deleteAssembly = (bucket: string) => {
    const entry = assemblies.get(bucket);
    if (!entry) return;
    totalAssemblyBytes -= entry.bytes;
    assemblies.delete(bucket);
  };
  const pruneAssemblies = (ts: number) => {
    for (const [bucket, entry] of assemblies) {
      if (ts - entry.startedAtMs >= ASSEMBLY_TTL_MS) {
        deleteAssembly(bucket);
      } else {
        break;
      }
    }
  };
  const ensureCapacity = (incomingBytes: number, preserveBucket?: string) => {
    while (
      assemblies.size > 0 &&
      (assemblies.size > MAX_ASSEMBLIES || totalAssemblyBytes + incomingBytes > MAX_ASSEMBLY_BYTES)
    ) {
      let evictKey: string | undefined;
      for (const candidate of assemblies.keys()) {
        if (candidate !== preserveBucket) {
          evictKey = candidate;
          break;
        }
      }
      if (evictKey === undefined) break;
      deleteAssembly(evictKey);
    }
  };

  return {
    clear() {
      assemblies.clear();
      totalAssemblyBytes = 0;
    },
    encode(roomId: string, frame: FanoutFrame): StreamNotice[] {
      const nonce = NodeCrypto.randomBytes(nonceBytes);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
      const data = cipher.update(JSON.stringify({ roomId, frame }), "utf8");
      cipher.final();
      const tag = cipher.getAuthTag();
      const reply = Buffer.concat([nonce, data, tag], nonceBytes + data.length + tagBytes);
      const count = Math.ceil(reply.length / partBytes);
      const messageId = count > 1 ? `${++nextSeq}-${nonce.toString("base64url")}` : undefined;
      return Array.from({ length: count }, (_, index) => ({
        type: "fanout",
        ...(messageId === undefined ? {} : { id: messageId }),
        index,
        last: index === count - 1,
        payload: reply.subarray(index * partBytes, (index + 1) * partBytes).toString("base64"),
      }));
    },
    receive(notice: StreamNotice): { roomId: string; frame: FanoutFrame } | undefined {
      if (assemblies.size > 0) pruneAssemblies(performance.now());
      let reply: Buffer;
      if (notice.index === 0 && notice.last) {
        reply = Buffer.from(notice.payload, "base64");
      } else {
        const ts = performance.now();
        const bucket = notice.id ?? "legacy";
        const chunk = Buffer.from(notice.payload, "base64");
        if (chunk.length > MAX_SINGLE_ASSEMBLY_BYTES) {
          deleteAssembly(bucket);
          return undefined;
        }
        if (notice.index === 0) {
          deleteAssembly(bucket);
          ensureCapacity(chunk.length);
          if (assemblies.size >= MAX_ASSEMBLIES) {
            const oldest = assemblies.keys().next().value;
            if (oldest !== undefined) deleteAssembly(oldest);
          }
          assemblies.set(bucket, { parts: [], bytes: 0, startedAtMs: ts });
        }
        const entry = assemblies.get(bucket);
        if (!entry || notice.index !== entry.parts.length || notice.index >= maxParts) {
          deleteAssembly(bucket);
          return;
        }
        if (entry.bytes + chunk.length > MAX_SINGLE_ASSEMBLY_BYTES) {
          deleteAssembly(bucket);
          return undefined;
        }
        ensureCapacity(chunk.length, bucket);
        if (!assemblies.has(bucket) || totalAssemblyBytes + chunk.length > MAX_ASSEMBLY_BYTES) {
          deleteAssembly(bucket);
          return undefined;
        }
        entry.parts.push(chunk);
        entry.bytes += chunk.length;
        totalAssemblyBytes += chunk.length;
        if (!notice.last) return;
        reply = Buffer.concat(entry.parts);
        deleteAssembly(bucket);
      }
      if (reply.length < nonceBytes + tagBytes) return undefined;
      try {
        const decipher = NodeCrypto.createDecipheriv(
          "aes-256-gcm",
          key,
          reply.subarray(0, nonceBytes),
        );
        decipher.setAuthTag(reply.subarray(-tagBytes));
        const data = decipher.update(reply.subarray(nonceBytes, -tagBytes));
        decipher.final();
        const envelope = Option.getOrUndefined(decodeEnvelope(data.toString("utf8")));
        if (!envelope || !fanoutTypes.has(envelope.frame.type)) return undefined;
        return { roomId: envelope.roomId, frame: envelope.frame as FanoutFrame };
      } catch {
        return undefined;
      }
    },
  };
}
