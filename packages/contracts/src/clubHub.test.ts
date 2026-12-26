import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { HubMemoryPutResult } from "./clubHub.ts";

const encodeMemoryPutResult = Schema.encodeSync(HubMemoryPutResult);
const decodeMemoryPutResult = Schema.decodeSync(HubMemoryPutResult);

describe("HubMemoryPutResult", () => {
  const memory = {
    content: "服务端最新记忆",
    version: 3,
    updatedAt: "2026-11-27T02:05:00.000Z",
    updatedBy: "user-1",
  };

  it("preserves conflict code and message when encoding and decoding HTTP 409 payloads", () => {
    const conflict = {
      code: "conflict" as const,
      message: "版本冲突",
      memory,
    };
    const encoded = encodeMemoryPutResult(conflict);
    expect(encoded).toEqual(conflict);
    expect(decodeMemoryPutResult(encoded)).toEqual(conflict);
  });

  it("round-trips successful memory save payloads", () => {
    const saved = { memory };
    const encoded = encodeMemoryPutResult(saved);
    expect(encoded).toEqual(saved);
    expect(decodeMemoryPutResult(encoded)).toEqual(saved);
  });
});
