import * as NodeZlib from "node:zlib";

/**
 * Scalar columns already persisted on `orchestration_v2_projection_nodes`.
 * Omitting them from `payload_json` avoids storing ~1.1 KB of duplicate composite IDs per row
 * while keeping `runtimeRequestId`, `checkpointScopeId`, `countsForRun`, `nativeItemRef`, and
 * any future fields intact inside `payload_json`.
 */
const NODE_SCALAR_JSON_KEYS = new Set([
  "id",
  "threadId",
  "runId",
  "parentNodeId",
  "rootNodeId",
  "kind",
  "status",
  "providerThreadId",
  "providerTurnId",
  "startedAt",
  "completedAt",
]);

export interface NodeHydrateRow {
  readonly node_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly parent_node_id: string | null;
  readonly root_node_id: string;
  readonly kind: string;
  readonly status: string;
  readonly provider_thread_id: string | null;
  readonly provider_turn_id: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly payload_json: string;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Strips the 11 scalar column fields from a serialized `OrchestrationV2Node` JSON string.
 * Returns `changed: false` if the payload is already compact or not a plain JSON object.
 */
export function compactNodePayloadJson(fullPayloadJson: string): {
  readonly compactJson: string;
  readonly changed: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fullPayloadJson);
  } catch {
    return { compactJson: fullPayloadJson, changed: false };
  }
  if (!isPlainRecord(parsed)) {
    return { compactJson: fullPayloadJson, changed: false };
  }
  let stripped = false;
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (NODE_SCALAR_JSON_KEYS.has(key)) {
      stripped = true;
    } else {
      compact[key] = value;
    }
  }
  if (!stripped) {
    return { compactJson: fullPayloadJson, changed: false };
  }
  return { compactJson: JSON.stringify(compact), changed: true };
}

/**
 * Reconstructs a full `OrchestrationV2Node` JSON string from scalar columns + compact `payload_json`.
 * Legacy rows whose `payload_json` already contains `id` and `threadId` pass through unchanged.
 */
export function hydrateNodePayloadJson(row: NodeHydrateRow): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return row.payload_json;
  }
  if (!isPlainRecord(parsed)) {
    return row.payload_json;
  }
  if ("id" in parsed && "threadId" in parsed) {
    return row.payload_json;
  }
  return JSON.stringify({
    id: row.node_id,
    threadId: row.thread_id,
    runId: row.run_id,
    parentNodeId: row.parent_node_id,
    rootNodeId: row.root_node_id,
    kind: row.kind,
    status: row.status,
    providerThreadId: row.provider_thread_id,
    providerTurnId: row.provider_turn_id,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    ...parsed,
  });
}

/**
 * Hydrates a node row when scalar columns were packed via SQL `json_object(...)` (e.g. UNION ALL).
 */
export function hydrateNodePayloadFromColumnsJson(
  payloadJson: string,
  columnsJson: string | null,
): string {
  if (columnsJson === null) return payloadJson;
  let parsed: unknown;
  let columns: unknown;
  try {
    parsed = JSON.parse(payloadJson);
    columns = JSON.parse(columnsJson);
  } catch {
    return payloadJson;
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(columns)) {
    return payloadJson;
  }
  if ("id" in parsed && "threadId" in parsed) {
    return payloadJson;
  }
  return JSON.stringify({ ...columns, ...parsed });
}

function jsonValuesDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesDeepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (Array.isArray(right) || !isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of rightKeys) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) return false;
    if (!jsonValuesDeepEqual(left[key], right[key])) return false;
  }
  return true;
}

export function jsonDeepEqual(leftJson: string, rightJson: string): boolean {
  if (leftJson === rightJson) return true;
  let actual: unknown;
  let expected: unknown;
  try {
    actual = JSON.parse(leftJson);
    expected = JSON.parse(rightJson);
  } catch {
    return false;
  }
  return jsonValuesDeepEqual(actual, expected);
}

/**
 * Compares a stored node row (either compact or legacy full JSON) against a freshly encoded
 * canonical `OrchestrationV2Node` payload JSON, independent of object key ordering.
 */
export function nodeRowMatchesEncodedPayload(
  row: NodeHydrateRow,
  expectedFullPayloadJson: string,
): boolean {
  return jsonDeepEqual(hydrateNodePayloadJson(row), expectedFullPayloadJson);
}

/**
 * Compares a stored turn-item row (either compressed `work_body_z` or inline JSON) against a
 * freshly encoded canonical `OrchestrationV2TurnItem` payload JSON, independent of key ordering.
 */
export function turnItemRowMatchesEncodedPayload(
  row: { readonly payload_json: string; readonly work_body_z: Uint8Array | null },
  expectedFullPayloadJson: string,
): boolean {
  if (row.work_body_z === null && row.payload_json === expectedFullPayloadJson) {
    return true;
  }
  try {
    return jsonDeepEqual(
      hydrateTurnItemPayloadJson(row.payload_json, row.work_body_z),
      expectedFullPayloadJson,
    );
  } catch {
    return false;
  }
}

// Binary format for `work_body_z`: [0..1] "TZ", [2] version=1, [3] flags=0,
// [4..7] uint32LE exact UTF-8 byte count of text leaves in `$.output`, [8..] raw deflate JSON.
const WORK_BODY_MAGIC_0 = 0x54;
const WORK_BODY_MAGIC_1 = 0x5a;
const WORK_BODY_VERSION = 1;
const WORK_BODY_HEADER_BYTES = 8;
const WORK_BODY_MIN_FIELD_BYTES = 512;
const WORK_BODY_MIN_SAVINGS_BYTES = 16;

const COMPRESSIBLE_TURN_ITEM_TYPES = new Set(["command_execution", "dynamic_tool", "reasoning"]);

function sumJsonTextLeafUtf8Bytes(value: unknown): number {
  if (typeof value === "string") {
    return Buffer.byteLength(value, "utf8");
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const entry of value) total += sumJsonTextLeafUtf8Bytes(entry);
    return total;
  }
  if (isPlainRecord(value)) {
    let total = 0;
    for (const entry of Object.values(value)) total += sumJsonTextLeafUtf8Bytes(entry);
    return total;
  }
  return 0;
}

export interface CompressedTurnItemPayload {
  readonly payloadJson: string;
  readonly workBodyZ: Uint8Array | null;
  readonly changed: boolean;
}

/**
 * Moves large work-body fields (`command_execution.output/input`, `dynamic_tool.output/input`,
 * `reasoning.text`) out of `payload_json` into a raw-deflated binary blob when compression saves
 * space. Leaves all SQL-queried fields (`toolName`, `input = 'Preparing workspace'`, `status`,
 * `messageId`, etc.) intact inside `payload_json`.
 */
export function compressTurnItemPayload(
  type: string,
  payloadJson: string,
): CompressedTurnItemPayload {
  if (!COMPRESSIBLE_TURN_ITEM_TYPES.has(type) || payloadJson.length < WORK_BODY_MIN_FIELD_BYTES) {
    return { payloadJson, workBodyZ: null, changed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return { payloadJson, workBodyZ: null, changed: false };
  }
  if (!isPlainRecord(parsed)) {
    return { payloadJson, workBodyZ: null, changed: false };
  }

  const extracted: Record<string, unknown> = {};
  if (type === "command_execution") {
    if (typeof parsed.output === "string" && parsed.output.length >= WORK_BODY_MIN_FIELD_BYTES) {
      extracted.output = parsed.output;
    }
    if (
      typeof parsed.input === "string" &&
      parsed.input.length >= WORK_BODY_MIN_FIELD_BYTES &&
      parsed.input !== "Preparing workspace"
    ) {
      extracted.input = parsed.input;
    }
  } else if (type === "dynamic_tool") {
    if (parsed.output !== undefined) {
      const serialized = JSON.stringify(parsed.output);
      if (serialized !== undefined && serialized.length >= WORK_BODY_MIN_FIELD_BYTES) {
        extracted.output = parsed.output;
      }
    }
    if (parsed.input !== undefined) {
      const serialized = JSON.stringify(parsed.input);
      if (serialized !== undefined && serialized.length >= WORK_BODY_MIN_FIELD_BYTES) {
        extracted.input = parsed.input;
      }
    }
  } else if (type === "reasoning") {
    if (typeof parsed.text === "string" && parsed.text.length >= WORK_BODY_MIN_FIELD_BYTES) {
      extracted.text = parsed.text;
    }
  }

  const extractedKeys = Object.keys(extracted);
  if (extractedKeys.length === 0) {
    return { payloadJson, workBodyZ: null, changed: false };
  }

  const extractedJson = JSON.stringify(extracted);
  const extractedBuf = Buffer.from(extractedJson, "utf8");
  const deflated = NodeZlib.deflateRawSync(extractedBuf, { level: 6 });
  if (
    deflated.byteLength + WORK_BODY_HEADER_BYTES + WORK_BODY_MIN_SAVINGS_BYTES >=
    extractedBuf.byteLength
  ) {
    return { payloadJson, workBodyZ: null, changed: false };
  }

  const outputTextBytes =
    parsed.output === undefined
      ? 0
      : Math.min(0xffff_ffff, sumJsonTextLeafUtf8Bytes(parsed.output));
  const packed = Buffer.allocUnsafe(WORK_BODY_HEADER_BYTES + deflated.byteLength);
  packed[0] = WORK_BODY_MAGIC_0;
  packed[1] = WORK_BODY_MAGIC_1;
  packed[2] = WORK_BODY_VERSION;
  packed[3] = 0;
  packed.writeUInt32LE(outputTextBytes, 4);
  deflated.copy(packed, WORK_BODY_HEADER_BYTES);

  const remaining: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(extracted, key)) {
      remaining[key] = value;
    }
  }

  return {
    payloadJson: JSON.stringify(remaining),
    workBodyZ: packed,
    changed: true,
  };
}

function toBufferView(blob: Uint8Array): Buffer {
  return Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
}

/**
 * Reassembles a turn item's `payload_json` with its compressed `work_body_z` blob when present.
 * Uncompressed rows (`workBodyZ == null`) return `payloadJson` with zero parsing overhead.
 */
export function hydrateTurnItemPayloadJson(
  payloadJson: string,
  workBodyZ: Uint8Array | null | undefined,
): string {
  if (workBodyZ == null || workBodyZ.byteLength === 0) {
    return payloadJson;
  }
  const buf = toBufferView(workBodyZ);
  if (
    buf.byteLength <= WORK_BODY_HEADER_BYTES ||
    buf[0] !== WORK_BODY_MAGIC_0 ||
    buf[1] !== WORK_BODY_MAGIC_1 ||
    buf[2] !== WORK_BODY_VERSION
  ) {
    throw new Error("Unsupported or corrupt work_body_z payload header");
  }
  const inflated = NodeZlib.inflateRawSync(buf.subarray(WORK_BODY_HEADER_BYTES)).toString("utf8");
  const base = JSON.parse(payloadJson);
  const extra = JSON.parse(inflated);
  if (!isPlainRecord(base) || !isPlainRecord(extra)) {
    throw new Error("Invalid JSON object in work_body_z hydration");
  }
  return JSON.stringify({ ...base, ...extra });
}
