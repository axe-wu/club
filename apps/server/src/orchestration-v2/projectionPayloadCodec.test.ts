import { assert, describe, it } from "@effect/vitest";

import {
  compactNodePayloadJson,
  compressTurnItemPayload,
  hydrateNodePayloadFromColumnsJson,
  hydrateNodePayloadJson,
  hydrateTurnItemPayloadJson,
  nodeRowMatchesEncodedPayload,
  turnItemRowMatchesEncodedPayload,
  type NodeHydrateRow,
} from "./projectionPayloadCodec.ts";

const readHeaderOutputBytes = (blob: Uint8Array) =>
  Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).readUInt32LE(4);

describe("projectionPayloadCodec", () => {
  it("compacts and losslessly hydrates node payloads while preserving non-column and unknown fields", () => {
    const full = {
      id: "node:1",
      threadId: "thread:1",
      runId: "run:1",
      parentNodeId: "node:root",
      rootNodeId: "node:root",
      kind: "tool_call",
      status: "completed",
      countsForRun: true,
      providerThreadId: "pt:1",
      providerTurnId: "pturn:1",
      nativeItemRef: { provider: "codex", nativeId: "native:1", meta: [1, 2] },
      runtimeRequestId: "req:1",
      checkpointScopeId: "scope:1",
      startedAt: "2026-12-17T00:00:00.000Z",
      completedAt: "2026-12-17T00:00:01.000Z",
      futureField: "preserved",
    };
    const fullJson = JSON.stringify(full);
    const { compactJson, changed } = compactNodePayloadJson(fullJson);
    assert.isTrue(changed);
    assert.deepEqual(JSON.parse(compactJson), {
      countsForRun: true,
      nativeItemRef: { provider: "codex", nativeId: "native:1", meta: [1, 2] },
      runtimeRequestId: "req:1",
      checkpointScopeId: "scope:1",
      futureField: "preserved",
    });
    // Compacting an already compact payload is a no-op.
    assert.isFalse(compactNodePayloadJson(compactJson).changed);

    const row: NodeHydrateRow = {
      node_id: full.id,
      thread_id: full.threadId,
      run_id: full.runId,
      parent_node_id: full.parentNodeId,
      root_node_id: full.rootNodeId,
      kind: full.kind,
      status: full.status,
      provider_thread_id: full.providerThreadId,
      provider_turn_id: full.providerTurnId,
      started_at: full.startedAt,
      completed_at: full.completedAt,
      payload_json: compactJson,
    };
    assert.deepEqual(JSON.parse(hydrateNodePayloadJson(row)), full);
    assert.isTrue(nodeRowMatchesEncodedPayload(row, fullJson));
    assert.isFalse(
      nodeRowMatchesEncodedPayload(
        row,
        JSON.stringify({
          ...full,
          nativeItemRef: { provider: "codex", nativeId: "native:changed", meta: [1, 2] },
        }),
      ),
    );

    // Legacy full-JSON row passes through unchanged and also matches.
    const legacyRow: NodeHydrateRow = { ...row, payload_json: fullJson };
    assert.strictEqual(hydrateNodePayloadJson(legacyRow), fullJson);
    assert.isTrue(nodeRowMatchesEncodedPayload(legacyRow, fullJson));

    // Columns-JSON hydration (used by recovery UNION ALL) preserves explicit nulls.
    const columnsJson = JSON.stringify({
      id: full.id,
      threadId: full.threadId,
      runId: full.runId,
      parentNodeId: full.parentNodeId,
      rootNodeId: full.rootNodeId,
      kind: full.kind,
      status: full.status,
      providerThreadId: full.providerThreadId,
      providerTurnId: full.providerTurnId,
      startedAt: full.startedAt,
      completedAt: full.completedAt,
    });
    assert.deepEqual(JSON.parse(hydrateNodePayloadFromColumnsJson(compactJson, columnsJson)), full);
  });

  it("compresses large work bodies losslessly, keeps SQL-queried fields inline, and skips incompressible data", () => {
    const commandOutput = "line of command output\n".repeat(400);
    const commandItem = {
      id: "item:cmd",
      type: "command_execution",
      input: "Preparing workspace",
      output: commandOutput,
    };
    const compressedCmd = compressTurnItemPayload("command_execution", JSON.stringify(commandItem));
    assert.isTrue(compressedCmd.changed);
    assert.isNotNull(compressedCmd.workBodyZ);
    const cmdStub = JSON.parse(compressedCmd.payloadJson) as Record<string, unknown>;
    assert.equal(cmdStub.input, "Preparing workspace");
    assert.isUndefined(cmdStub.output);
    assert.equal(
      readHeaderOutputBytes(compressedCmd.workBodyZ),
      Buffer.byteLength(commandOutput, "utf8"),
    );
    assert.deepEqual(
      JSON.parse(hydrateTurnItemPayloadJson(compressedCmd.payloadJson, compressedCmd.workBodyZ)),
      commandItem,
    );

    // Structured dynamic_tool output preserves toolName inline and records exact text-leaf bytes.
    const toolItem = {
      id: "item:tool",
      type: "dynamic_tool",
      toolName: "Read",
      input: { path: "a.ts", content: "const x = 1;\n".repeat(120) },
      output: {
        summary: "ok",
        chunks: ["hello world ".repeat(100), { detail: "中文内容".repeat(50) }],
      },
    };
    const compressedTool = compressTurnItemPayload("dynamic_tool", JSON.stringify(toolItem));
    assert.isTrue(compressedTool.changed);
    assert.isNotNull(compressedTool.workBodyZ);
    const toolStub = JSON.parse(compressedTool.payloadJson) as Record<string, unknown>;
    assert.equal(toolStub.toolName, "Read");
    assert.isUndefined(toolStub.input);
    assert.isUndefined(toolStub.output);
    const expectedTextBytes =
      Buffer.byteLength("ok", "utf8") +
      Buffer.byteLength("hello world ".repeat(100), "utf8") +
      Buffer.byteLength("中文内容".repeat(50), "utf8");
    assert.equal(readHeaderOutputBytes(compressedTool.workBodyZ), expectedTextBytes);
    assert.deepEqual(
      JSON.parse(hydrateTurnItemPayloadJson(compressedTool.payloadJson, compressedTool.workBodyZ)),
      toolItem,
    );
    assert.isTrue(
      turnItemRowMatchesEncodedPayload(
        { payload_json: compressedTool.payloadJson, work_body_z: compressedTool.workBodyZ },
        JSON.stringify(toolItem),
      ),
    );
    assert.isFalse(
      turnItemRowMatchesEncodedPayload(
        { payload_json: compressedTool.payloadJson, work_body_z: compressedTool.workBodyZ },
        JSON.stringify({ ...toolItem, status: "interrupted" }),
      ),
    );

    // When only `input` is large enough to compress, the header still records inline `output` text bytes.
    const largeInputSmallOutput = {
      id: "item:3",
      type: "dynamic_tool",
      toolName: "Write",
      input: { content: "line\n".repeat(300) },
      output: { message: "wrote file" },
    };
    const partialCompressed = compressTurnItemPayload(
      "dynamic_tool",
      JSON.stringify(largeInputSmallOutput),
    );
    assert.isTrue(partialCompressed.changed);
    assert.isNotNull(partialCompressed.workBodyZ);
    assert.equal(
      readHeaderOutputBytes(partialCompressed.workBodyZ),
      Buffer.byteLength("wrote file", "utf8"),
    );
    assert.deepEqual(
      JSON.parse(
        hydrateTurnItemPayloadJson(partialCompressed.payloadJson, partialCompressed.workBodyZ),
      ),
      largeInputSmallOutput,
    );

    // Non-work items, short work outputs below threshold, and already-stubbed rows remain unchanged.
    const userJson = JSON.stringify({ id: "item:u", type: "user_message", text: "a".repeat(4000) });
    assert.isFalse(compressTurnItemPayload("user_message", userJson).changed);

    const shortWorkJson = JSON.stringify({
      id: "item:short",
      type: "command_execution",
      input: "git status",
      output: "M src/index.ts\n".repeat(10),
    });
    const skippedShort = compressTurnItemPayload("command_execution", shortWorkJson);
    assert.isFalse(skippedShort.changed);
    assert.isNull(skippedShort.workBodyZ);

    const recompressedStub = compressTurnItemPayload(
      "command_execution",
      compressedCmd.payloadJson,
    );
    assert.isFalse(recompressedStub.changed);
    assert.isNull(recompressedStub.workBodyZ);

    // Corrupt header throws on hydration.
    assert.throws(() =>
      hydrateTurnItemPayloadJson("{}", Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 1])),
    );
  });
});
