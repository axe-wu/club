// @effect-diagnostics nodeBuiltinImport:off -- 与 WebSocket 升级共用 Node HTTP 服务与 CSP nonce。
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import {
  filterHubRelayHeaders,
  HUB_RELAY_BODY_MAX_BYTES,
  HUB_IMAGE_MAX_THUMBNAIL_BYTES,
  HUB_IMAGE_THUMBNAIL_MAX_EDGE,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  HubRoomAttachmentReadInput,
  HubSendAttachmentMessageInput,
  isHubThreadSnapshotPath,
  ClubMemoryPutInput,
  HubAnswerRoomMemoryRequestInput,
  HubCreateRoomMemoryRequestInput,
  HubOwnerMemoryPutInput,
  HubRemoveRoomMemberInput,
  HubUpdateRoomInput,
  HubAddMemberInput,
  HubAddMembersInput,
  HubAgentListInput,
  HubComputerEnrollInput,
  HubComputerRegisterInput,
  HubCreateRoomInput,
  HubDevSessionInput,
  HubDecideAgentApprovalInput,
  ClubLoginInput,
  HubPushDeviceRegisterInput,
  HubPushPreferencesPatch,
  HubRoomInput,
  HubRoomListInput,
  HubRoomMessagesInput,
  HubSendRoomMessageInput,
  HubSetTaskStatusInput,
  HubTakeoverTaskInput,
  HubPostTaskRecapInput,
  HubToggleReactionInput,
  HubUpdateProfileInput,
  HubUserListInput,
  HubSetAgentCollaborationInput,
  HubSetRoomPrefsInput,
  HubCreateOutreachInput,
  HubOutreachIdInput,
  HubOutreachMessagesInput,
  HubStartCustodyInput,
  HubUpdateOutreachInput,
} from "@t3tools/contracts";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { imageMimeType, isSvgAttachment } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import { isSqlError } from "effect/sql/SqlError";

import type { PushNotice } from "./apns.ts";
import {
  matchBuiltinAvatarPathname,
  readBuiltinAvatarAsset,
  resolveBuiltinAvatarsRoot,
} from "./avatars.ts";
import {
  createHeadlessRuntimeArchiveCache,
  renderPosixHeadlessInstallScript,
  renderWindowsHeadlessInstallScript,
  resolvePublicHubBaseUrl,
} from "./headlessRuntime.ts";
import {
  appendVaryAcceptEncoding,
  etagMatches,
  isForcedCompressionOverloaded,
  negotiateHttpEncodingPreference,
  reserveForcedCompressionSlot,
  sendJsonResponse,
} from "./compression.ts";
import type { SessionAuth } from "./sessionAuth.ts";
import { signIn } from "./password.ts";
import type { makeNodeGateway } from "./nodeGateway.ts";
import {
  HUB_RELAY_STREAM_BUFFER_MAX_BYTES,
  NodeRelayError,
  nodeRelayTarget,
  relayContentSecurityPolicy,
  relayRequestHeaders,
} from "./nodeRelay.ts";
import { forwardPeerHttp } from "./peerRelay.ts";
import { parseHubRequestUrl } from "./requestPath.ts";
import { HubError, HubMemoryVersionConflict, type HubStore } from "./store.ts";

export type HubTransport = {
  readonly store: HubStore;
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly push: {
    readonly configured: boolean;
    readonly notify: (userIds: readonly string[], notice: PushNotice) => void;
  };
  readonly authenticateToken: (
    token: string,
    options?: { readonly refreshProfile?: boolean; readonly allowNodeScope?: boolean },
  ) => Promise<string>;
};

/** 发消息的三个入口（WebSocket、HTTP 文字、HTTP 附件）共用：审批与 @ 推送逐人投递。 */
export function notifySendPushes(
  push: HubTransport["push"],
  {
    approvalPushes,
    mentionPushes,
  }: {
    readonly approvalPushes?: ReadonlyArray<{ userId: string; notice: PushNotice }> | undefined;
    readonly mentionPushes: ReadonlyArray<{ userId: string; notice: PushNotice }>;
  },
) {
  for (const { userId, notice } of [...(approvalPushes ?? []), ...mentionPushes]) {
    push.notify([userId], notice);
  }
}

const decodeDevSession = Schema.decodeSync(Schema.fromJsonString(HubDevSessionInput));
const decodeComputerEnroll = Schema.decodeSync(Schema.fromJsonString(HubComputerEnrollInput));
const decodeComputerRegister = Schema.decodeSync(Schema.fromJsonString(HubComputerRegisterInput));
const decodeRoomUpdate = Schema.decodeSync(Schema.fromJsonString(HubUpdateRoomInput));
const decodeMemberRemove = Schema.decodeUnknownSync(HubRemoveRoomMemberInput);
const decodeMemoryPut = Schema.decodeSync(Schema.fromJsonString(ClubMemoryPutInput));
const decodeOwnerMemoryPut = Schema.decodeSync(Schema.fromJsonString(HubOwnerMemoryPutInput));
const decodeMemoryProposal = Schema.decodeSync(
  Schema.fromJsonString(HubCreateRoomMemoryRequestInput),
);
const decodeMemoryAnswer = Schema.decodeSync(
  Schema.fromJsonString(HubAnswerRoomMemoryRequestInput),
);
const decodeRoomCreate = Schema.decodeSync(Schema.fromJsonString(HubCreateRoomInput));
const decodeMemberAdd = Schema.decodeSync(Schema.fromJsonString(HubAddMemberInput));
const decodeMembersAdd = Schema.decodeSync(Schema.fromJsonString(HubAddMembersInput));
const decodePushDevice = Schema.decodeSync(Schema.fromJsonString(HubPushDeviceRegisterInput));
const decodePushDeviceId = Schema.decodeSync(HubPushDeviceRegisterInput.fields.deviceId);
const decodePushPreferences = Schema.decodeSync(Schema.fromJsonString(HubPushPreferencesPatch));
const decodeAttachmentSend = Schema.decodeUnknownSync(HubSendAttachmentMessageInput);
const decodeAttachmentRead = Schema.decodeUnknownSync(HubRoomAttachmentReadInput);
const decodeRoom = Schema.decodeSync(HubRoomInput);
const decodeRoomList = Schema.decodeSync(HubRoomListInput);
const decodeRoomMessages = Schema.decodeUnknownSync(HubRoomMessagesInput);
const decodeRoomMessageSend = Schema.decodeSync(Schema.fromJsonString(HubSendRoomMessageInput));
const decodeTaskRecap = Schema.decodeSync(
  Schema.fromJsonString(HubPostTaskRecapInput.mapFields(({ roomId: _, ...fields }) => fields)),
);
const decodeTaskStatus = Schema.decodeSync(
  Schema.fromJsonString(HubSetTaskStatusInput.mapFields(({ roomId: _, ...fields }) => fields)),
);
const decodeTaskTakeover = Schema.decodeSync(
  Schema.fromJsonString(HubTakeoverTaskInput.mapFields(({ roomId: _, ...fields }) => fields)),
);
const decodeReaction = Schema.decodeSync(
  Schema.fromJsonString(HubToggleReactionInput.mapFields(({ roomId: _, ...fields }) => fields)),
);
const decodeDecision = Schema.decodeSync(
  Schema.fromJsonString(
    HubDecideAgentApprovalInput.mapFields(({ decision, scope }) => ({ decision, scope })),
  ),
);
const decodeApprovalInput = Schema.decodeSync(HubDecideAgentApprovalInput);
const decodeAgentList = Schema.decodeSync(HubAgentListInput);
const decodeProfile = Schema.decodeSync(Schema.fromJsonString(HubUpdateProfileInput));
const decodeUserList = Schema.decodeSync(HubUserListInput);
const decodeRoomPrefsBody = Schema.decodeSync(
  Schema.fromJsonString(HubSetRoomPrefsInput.mapFields(({ muted, hidden }) => ({ muted, hidden }))),
);
const decodeRoomPrefs = Schema.decodeSync(HubSetRoomPrefsInput);
const decodeCollaboration = Schema.decodeSync(
  Schema.fromJsonString(HubSetAgentCollaborationInput.mapFields(({ enabled }) => ({ enabled }))),
);
const decodeCollaborationInput = Schema.decodeSync(HubSetAgentCollaborationInput);
const decodeOutreachCreate = Schema.decodeSync(Schema.fromJsonString(HubCreateOutreachInput));
const decodeOutreachUpdate = Schema.decodeSync(Schema.fromJsonString(HubUpdateOutreachInput));
const decodeCustodyStart = Schema.decodeSync(Schema.fromJsonString(HubStartCustodyInput));
const decodeOutreachId = Schema.decodeSync(HubOutreachIdInput);
const decodeOutreachMessages = Schema.decodeUnknownSync(HubOutreachMessagesInput);

const MAX_BODY_BYTES = 64 * 1024;
const statuses = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  disabled: 404,
  conflict: 409,
  rate_limited: 429,
} as const;

function isNodeScopedHttpRoute(method: string | undefined, pathname: string): boolean {
  if ((method === "GET" || method === "HEAD") && pathname === "/api/hub/computers/runtime.tar.gz") {
    return true;
  }
  if (method === "POST" && pathname === "/api/hub/logout") return true;
  if (method === "PUT" && pathname === "/api/hub/owner-memory") return true;
  if (method === "GET" && /^\/api\/hub\/rooms\/[^/]+\/attachments\/[^/]+$/.test(pathname)) {
    return true;
  }
  if (
    (method === "GET" || method === "PUT") &&
    /^\/api\/hub\/rooms\/[^/]+\/memory$/.test(pathname)
  ) {
    return true;
  }
  if (
    (method === "GET" || method === "POST") &&
    /^\/api\/hub\/rooms\/[^/]+\/memory-requests$/.test(pathname)
  ) {
    return true;
  }
  if ((method === "GET" || method === "POST") && pathname === "/api/hub/outreaches") return true;
  if (method === "GET" && /^\/api\/hub\/outreaches\/[^/]+\/messages$/.test(pathname)) return true;
  if (method === "POST" && /^\/api\/hub\/outreaches\/[^/]+\/(?:update|terminate)$/.test(pathname)) {
    return true;
  }
  if ((method === "GET" || method === "POST") && pathname === "/api/hub/custody") return true;
  if (method === "POST" && pathname === "/api/hub/custody/stop") return true;
  return false;
}

const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS_PER_SOURCE = 20;
const MAX_ATTEMPTS_GLOBAL = 120;

function createAttemptLimiter() {
  const attempts = new Set<{ source: string; at: number }>();
  return (source: string) => {
    // @effect-diagnostics-next-line globalDate:off -- HTTP requests share a rolling window.
    const at = Date.now();
    let count = 0;
    for (const attempt of attempts) {
      if (attempt.at <= at - ATTEMPT_WINDOW_MS) attempts.delete(attempt);
      else if (attempt.source === source) count++;
    }
    if (count >= MAX_ATTEMPTS_PER_SOURCE || attempts.size >= MAX_ATTEMPTS_GLOBAL) return;
    return () => attempts.add({ source, at });
  };
}

export function bearerToken(authorization: string | undefined) {
  const token = /^Bearer ([^ ]+)$/i.exec(authorization ?? "")?.[1];
  if (!token) throw new HubError({ code: "unauthorized", message: "需要登录会话" });
  return token;
}

const isHubError = Schema.is(HubError);
const isMemoryVersionConflict = Schema.is(HubMemoryVersionConflict);

export interface HubInternalErrorContext {
  readonly frameType?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly method?: string | undefined;
}

export interface HubInternalErrorDiagnostics {
  readonly reason: string;
  readonly sqlOperation?: string;
  readonly sqlMessage?: string;
  readonly sqlState?: string;
  readonly pgSeverity?: string;
  readonly pgSchema?: string;
  readonly pgTable?: string;
  readonly pgColumn?: string;
  readonly pgDataType?: string;
  readonly pgConstraint?: string;
  readonly pgRoutine?: string;
  readonly causeName?: string;
  readonly causeMessage?: string;
  readonly stackTop?: string;
}

function readSafeDiagnosticString(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function sanitizeDiagnosticMessage(value: unknown, maxLength = 120): string | undefined {
  const base = readSafeDiagnosticString(value, maxLength * 2);
  if (!base) return undefined;
  const redacted = base
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /\b(token|secret|password|passwd|apikey|api_key|authorization)\s*([:=])\s*\S+/gi,
      "$1$2[redacted]",
    )
    .replace(/\/\/[^/\s@]+@/g, "//")
    .replace(/[?#][^\s)"']*/g, "")
    .replace(/'[^']*'/g, "'[redacted]'")
    .replace(/"[^"]{33,}"/g, '"[redacted]"');
  return readSafeDiagnosticString(redacted, maxLength);
}

function firstStackFrame(stack: string | undefined): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\n");
  // 跳过第 0 行（`ErrorName: message`），避免把可能包含用户输入或凭据的错误文案写入日志。
  for (let index = 1; index < lines.length; index += 1) {
    const match = /^\s*at\s+(.+)$/.exec(lines[index]!);
    if (!match?.[1]) continue;
    const sanitized = match[1]
      .replace(/\/\/[^/\s@]+@/g, "//")
      .replace(/[?#][^)\s]*/g, "")
      .trim();
    const bounded = readSafeDiagnosticString(sanitized, 200);
    if (bounded) return bounded;
  }
  return undefined;
}

/** 提取 500 错误的结构性脱敏诊断字段：严禁包含消息正文、用户输入、凭据、SQL 原文或绑定参数值。 */
export function describeInternalError(error: unknown): HubInternalErrorDiagnostics {
  const sqlError = isSqlError(error)
    ? error
    : error instanceof Error && isSqlError(error.cause)
      ? error.cause
      : undefined;
  if (sqlError) {
    const rawCause: unknown = sqlError.reason.cause;
    const causeRecord =
      typeof rawCause === "object" && rawCause !== null
        ? (rawCause as Record<string, unknown>)
        : undefined;
    const sqlOperation = readSafeDiagnosticString(sqlError.reason.operation, 64);
    const sqlMessage = sanitizeDiagnosticMessage(sqlError.reason.message, 120);
    const sqlState = readSafeDiagnosticString(causeRecord?.code, 32);
    const pgSeverity = readSafeDiagnosticString(
      causeRecord?.severityUnlocalized ?? causeRecord?.severity,
      32,
    );
    const pgSchema = readSafeDiagnosticString(causeRecord?.schema);
    const pgTable = readSafeDiagnosticString(causeRecord?.table);
    const pgColumn = readSafeDiagnosticString(causeRecord?.column);
    const pgDataType = readSafeDiagnosticString(causeRecord?.dataType);
    const pgConstraint =
      readSafeDiagnosticString(causeRecord?.constraint) ??
      (sqlError.reason._tag === "UniqueViolation"
        ? readSafeDiagnosticString(sqlError.reason.constraint)
        : undefined);
    const pgRoutine = readSafeDiagnosticString(causeRecord?.routine);
    const hasPgFields =
      sqlState !== undefined ||
      pgTable !== undefined ||
      pgConstraint !== undefined ||
      pgRoutine !== undefined;
    // 无 SQLSTATE 的驱动层报错（如 CodecError / Failed to decode row / COMMIT rolled back）保留脱敏后的 causeName、短信息与栈顶，便于定位根因。
    const causeName =
      !hasPgFields && rawCause instanceof Error
        ? readSafeDiagnosticString(rawCause.name)
        : !hasPgFields && typeof causeRecord?._tag === "string"
          ? readSafeDiagnosticString(causeRecord._tag)
          : undefined;
    const causeMessage =
      !hasPgFields && rawCause instanceof Error
        ? sanitizeDiagnosticMessage(rawCause.message, 120)
        : !hasPgFields && typeof causeRecord?.message === "string"
          ? sanitizeDiagnosticMessage(causeRecord.message, 120)
          : undefined;
    const stackTop =
      !hasPgFields && rawCause instanceof Error ? firstStackFrame(rawCause.stack) : undefined;
    return {
      reason: sqlError.reason._tag,
      ...(sqlOperation ? { sqlOperation } : {}),
      ...(sqlMessage ? { sqlMessage } : {}),
      ...(sqlState ? { sqlState } : {}),
      ...(pgSeverity ? { pgSeverity } : {}),
      ...(pgSchema ? { pgSchema } : {}),
      ...(pgTable ? { pgTable } : {}),
      ...(pgColumn ? { pgColumn } : {}),
      ...(pgDataType ? { pgDataType } : {}),
      ...(pgConstraint ? { pgConstraint } : {}),
      ...(pgRoutine ? { pgRoutine } : {}),
      ...(causeName ? { causeName } : {}),
      ...(causeMessage ? { causeMessage } : {}),
      ...(stackTop ? { stackTop } : {}),
    };
  }
  if (error instanceof Error) {
    const stackTop = firstStackFrame(error.stack);
    return {
      reason: readSafeDiagnosticString(error.name) ?? "Error",
      ...(stackTop ? { stackTop } : {}),
    };
  }
  return { reason: typeof error };
}

export function buildInternalErrorLog(
  error: unknown,
  context?: HubInternalErrorContext,
): Record<string, string> {
  const diagnostics = describeInternalError(error);
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(diagnostics)) {
    if (value !== undefined) fields[key] = value;
  }
  if (context) {
    for (const [key, value] of Object.entries(context)) {
      if (value !== undefined) fields[key] = value;
    }
  }
  return fields;
}

export function transportError(error: unknown, context?: HubInternalErrorContext) {
  if (error instanceof NodeRelayError) {
    return { status: error.status, code: "relay_unavailable", message: error.message };
  }
  if (isMemoryVersionConflict(error)) {
    const { code, message, memory } = error;
    return { status: statuses[code], code, message, memory };
  }
  if (isHubError(error)) {
    return { status: statuses[error.code], code: error.code, message: error.message };
  }
  if (Schema.isSchemaError(error)) {
    return { status: 400, code: "invalid_request", message: "请求格式无效" };
  }
  Effect.runSync(Effect.logError("Hub 请求处理失败", buildInternalErrorLog(error, context)));
  return { status: 500, code: "internal", message: "服务处理请求失败" };
}

async function readChunks(request: NodeHttp.IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new HubError({ code: "invalid_request", message: "请求内容超过大小限制" });
    }
    chunks.push(chunk);
  }
  return chunks;
}

async function readBody<T>(
  request: NodeHttp.IncomingMessage,
  decode: (body: string) => T,
  limit = MAX_BODY_BYTES,
) {
  return decode(Buffer.concat(await readChunks(request, limit)).toString());
}

async function readAttachmentMessage(request: NodeHttp.IncomingMessage, roomId: string) {
  const maxFileMb = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
  const maxTotalMb = Math.round(HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024));
  const contentType = request.headers["content-type"];
  if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) {
    throw new HubError({ code: "invalid_request", message: "附件请求格式无效" });
  }
  const chunks = await readChunks(
    request,
    HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES +
      MAX_BODY_BYTES +
      HUB_MESSAGE_MAX_ATTACHMENTS * HUB_IMAGE_MAX_THUMBNAIL_BYTES,
  );
  let form: FormData;
  let message: unknown;
  try {
    // Let the multipart parser assemble the bounded chunks once.
    form = await new Response(ReadableStream.from(chunks), {
      headers: { "content-type": contentType },
    }).formData();
    message = JSON.parse(String(form.get("message")));
  } catch {
    throw new HubError({ code: "invalid_request", message: "附件请求格式无效" });
  }
  const entries = form.getAll("file");
  const files = entries.filter((file): file is File => typeof file !== "string");
  if (
    !message ||
    typeof message !== "object" ||
    files.length !== entries.length ||
    files.length === 0
  ) {
    throw new HubError({ code: "invalid_request", message: "附件请求格式无效" });
  }
  if (files.length > HUB_MESSAGE_MAX_ATTACHMENTS) {
    throw new HubError({
      code: "invalid_request",
      message: `每条消息最多上传 ${HUB_MESSAGE_MAX_ATTACHMENTS} 个附件`,
    });
  }
  if (files.some(({ size }) => size === 0)) {
    throw new HubError({ code: "invalid_request", message: "不能发送空文件" });
  }
  if (files.some(({ size }) => size > HUB_MESSAGE_MAX_ATTACHMENT_BYTES)) {
    throw new HubError({
      code: "invalid_request",
      message: `单个附件不能超过 ${maxFileMb} MB`,
    });
  }
  if (files.reduce((total, { size }) => total + size, 0) > HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES) {
    throw new HubError({
      code: "invalid_request",
      message: `单条消息附件合计不能超过 ${maxTotalMb} MB`,
    });
  }
  const metadata = "files" in message ? message.files : null;
  if (metadata !== null && (!Array.isArray(metadata) || metadata.length !== files.length)) {
    throw new HubError({ code: "invalid_request", message: "附件描述与文件不匹配" });
  }
  const thumbnails = new Map<number, Uint8Array>();
  for (const [key, value] of form.entries()) {
    if (!key.startsWith("thumbnail-")) continue;
    const index = Number(key.slice("thumbnail-".length));
    if (
      !Number.isInteger(index) ||
      !files[index] ||
      key !== `thumbnail-${index}` ||
      thumbnails.has(index) ||
      typeof value === "string" ||
      value.size > HUB_IMAGE_MAX_THUMBNAIL_BYTES
    ) {
      throw new HubError({ code: "invalid_request", message: "图片预览无效" });
    }
    const bytes = new Uint8Array(await value.arrayBuffer());
    const size = readImageDimensions(bytes);
    if (
      bytes[0] !== 0xff ||
      bytes[1] !== 0xd8 ||
      !size ||
      Math.max(size.width, size.height) > HUB_IMAGE_THUMBNAIL_MAX_EDGE
    ) {
      throw new HubError({ code: "invalid_request", message: "图片预览格式无效" });
    }
    thumbnails.set(index, bytes);
  }
  const input = decodeAttachmentSend({
    ...message,
    roomId,
    files: await Promise.all(
      files.map(async (file, index) => ({
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        ...metadata?.[index],
        ...(thumbnails.has(index) ? { thumbnail: thumbnails.get(index) } : {}),
        data: new Uint8Array(await file.arrayBuffer()),
      })),
    ),
  });
  for (const file of input.files) {
    if (!file.thumbnail) continue;
    if (
      isSvgAttachment(file) ||
      (!file.mimeType.toLowerCase().startsWith("image/") && !imageMimeType(file))
    ) {
      throw new HubError({ code: "invalid_request", message: "只有图片可以附带预览" });
    }
  }
  return input;
}

export function createHttpHandler(
  { run, store, push, authenticateToken }: HubTransport,
  allowDevAuth: boolean,
  nodes: Pick<ReturnType<typeof makeNodeGateway>, "resolveRelay">,
  sessionAuth: SessionAuth,
  inviteCode?: string,
  avatarsDir?: string,
  headlessRuntime?: {
    readonly archivePath?: string;
    readonly publicHubBaseUrl?: string;
    readonly hubResource?: string;
  },
) {
  const avatarsRoot = resolveBuiltinAvatarsRoot(avatarsDir);
  const headlessRuntimeCache = createHeadlessRuntimeArchiveCache(headlessRuntime?.archivePath);
  const checkLoginFailures = createAttemptLimiter();
  // Bound expensive password work independently of the proxy's failed sign-ins.
  const signIns = Semaphore.makeUnsafe(4);
  let pendingSignIns = 0;
  const decodeLogin = Schema.decodeSync(Schema.fromJsonString(ClubLoginInput));
  const checkEnrollAttempts = createAttemptLimiter();

  const buildRelayResponseHeaders = (
    targetPath: string,
    rawHeaders: Readonly<Record<string, string | ReadonlyArray<string>>>,
  ) => {
    const headers = filterHubRelayHeaders(rawHeaders, [
      "clear-site-data",
      "service-worker-allowed",
    ]);
    // 节点可提供自定义文件。隔离浏览器页面，避免节点内容获得 Hub 同源权限；
    // 对受控的 /api/assets 与访客渲染内联 HTML 保留无同源权限的交互沙箱策略。
    headers["content-security-policy"] = relayContentSecurityPolicy(targetPath, headers);
    headers["x-content-type-options"] = "nosniff";
    for (const [name, value] of Object.entries(headers)) {
      NodeHttp.validateHeaderName(name);
      for (const entry of typeof value === "string" ? [value] : value) {
        NodeHttp.validateHeaderValue(name, entry);
      }
    }
    return headers;
  };

  const handleRedirectable = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    url: URL,
  ): Promise<boolean> => {
    const { pathname, searchParams } = url;
    const method = request.method;

    if (
      (method === "GET" || method === "HEAD") &&
      (pathname === "/api/hub/computers/install.sh" ||
        pathname === "/api/hub/computers/install.ps1")
    ) {
      const publicBaseUrl = resolvePublicHubBaseUrl(request, headlessRuntime);
      const isPowerShell = pathname.endsWith(".ps1");
      const script = isPowerShell
        ? renderWindowsHeadlessInstallScript(publicBaseUrl)
        : renderPosixHeadlessInstallScript(publicBaseUrl);
      const body = Buffer.from(script, "utf8");
      response.writeHead(200, {
        "content-type": isPowerShell
          ? "text/plain; charset=utf-8"
          : "text/x-shellscript; charset=utf-8",
        "content-length": String(body.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      if (method === "HEAD") response.end();
      else response.end(body);
      return true;
    }

    if (
      (method === "GET" || method === "HEAD") &&
      pathname === "/api/hub/computers/runtime.tar.gz"
    ) {
      await authenticateToken(bearerToken(request.headers.authorization), { allowNodeScope: true });
      const archive = headlessRuntimeCache.read();
      if (!archive) {
        throw new HubError({
          code: "not_found",
          message: "当前 Hub 实例未提供无界面运行时包，请检查服务镜像部署",
        });
      }
      const etag = `"${archive.sha256}"`;
      const headers = {
        "content-disposition": 'attachment; filename="club-server.tar.gz"',
        "cache-control": "private, no-cache",
        etag,
        "x-club-runtime-sha256": archive.sha256,
        ...(archive.build ? { "x-club-runtime-build": archive.build } : {}),
        "x-content-type-options": "nosniff",
      };
      if (etagMatches(request.headers["if-none-match"], etag)) {
        response.writeHead(304, headers).end();
        return true;
      }
      response.writeHead(200, {
        ...headers,
        "content-type": "application/gzip",
        "content-length": String(archive.bytes.byteLength),
      });
      if (method === "HEAD") response.end();
      else response.end(archive.bytes);
      return true;
    }

    const attachmentPath = /^\/api\/hub\/rooms\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname);
    if (method === "GET" && attachmentPath) {
      const input = decodeAttachmentRead({
        roomId: attachmentPath[1]!,
        attachmentId: attachmentPath[2]!,
        ...(searchParams.has("variant") ? { variant: searchParams.get("variant") } : {}),
      });
      const userId = await authenticateToken(bearerToken(request.headers.authorization), {
        allowNodeScope: true,
      });
      const bytes = await run(store.readRoomAttachment(userId, input));
      response
        .writeHead(200, {
          "content-type": input.variant === "thumbnail" ? "image/jpeg" : "application/octet-stream",
          "content-disposition": "attachment",
          "content-length": String(bytes.byteLength),
          "cache-control": "private, no-store",
          "content-security-policy": "sandbox; default-src 'none'",
          "x-content-type-options": "nosniff",
        })
        .end(bytes);
      return true;
    }

    if (
      (method === "GET" || method === "HEAD") &&
      (pathname.startsWith("/avatars/v1/") || pathname.startsWith("/api/hub/avatars/v1/"))
    ) {
      const avatarPath = matchBuiltinAvatarPathname(pathname);
      const preference = negotiateHttpEncodingPreference(request.headers["accept-encoding"]);
      const isSvg = avatarPath !== null && /\.svg$/i.test(avatarPath);
      if (!preference.identityAcceptable && (!isSvg || !preference.encoding)) {
        response.writeHead(406, {
          "cache-control": "no-store",
          vary: appendVaryAcceptEncoding(response),
          "content-length": "0",
        });
        response.end();
        return true;
      }
      const asset =
        avatarPath !== null && avatarsRoot
          ? await readBuiltinAvatarAsset(avatarsRoot, avatarPath, preference.encoding, {
              force: !preference.identityAcceptable,
            })
          : null;
      if (!asset) {
        throw new HubError({ code: "not_found", message: "找不到内置头像" });
      }
      if (!preference.identityAcceptable && asset.encoding === null) {
        const status = asset.skippedDueToBackpressure ? 503 : 406;
        response.writeHead(status, {
          "cache-control": "no-store",
          ...(status === 503 ? { "retry-after": "1" } : {}),
          vary: appendVaryAcceptEncoding(response),
          "content-length": "0",
        });
        response.end();
        return true;
      }
      const vary = { vary: appendVaryAcceptEncoding(response) };
      const cacheHeaders = {
        etag: asset.etag,
        "cache-control": "public, max-age=86400",
        "x-content-type-options": "nosniff",
        ...vary,
        ...(asset.isSvg ? { "content-security-policy": "sandbox" } : {}),
      };
      if (etagMatches(request.headers["if-none-match"], asset.etag)) {
        response.writeHead(304, cacheHeaders).end();
        return true;
      }
      response.writeHead(200, {
        ...cacheHeaders,
        "content-type": asset.contentType,
        "content-length": String(asset.bytes.byteLength),
        ...(asset.encoding ? { "content-encoding": asset.encoding } : {}),
      });
      if (method === "HEAD") response.end();
      else response.end(asset.bytes);
      return true;
    }

    return false;
  };

  const route = async (request: NodeHttp.IncomingMessage, url: URL) => {
    const { pathname, searchParams } = url;
    const method = request.method;
    if (method === "GET" && (pathname === "/healthz" || pathname === "/api/hub/healthz"))
      return { ok: true };

    if (method === "POST" && pathname === "/api/hub/auth/login") {
      const input = await readBody(request, decodeLogin, 4096);
      const source = request.socket.remoteAddress ?? "unknown";
      if (pendingSignIns >= MAX_ATTEMPTS_GLOBAL)
        throw new HubError({ code: "rate_limited", message: "操作太频繁，请稍后再试" });
      pendingSignIns++;
      try {
        await run(signIns.take(1));
        const recordFailure = checkLoginFailures(source);
        try {
          if (!recordFailure)
            throw new HubError({ code: "rate_limited", message: "操作太频繁，请稍后再试" });
          return await signIn(input, inviteCode, store, run);
        } catch (cause) {
          if (isHubError(cause)) recordFailure?.();
          throw cause;
        } finally {
          await run(signIns.release(1));
        }
      } finally {
        pendingSignIns--;
      }
    }

    if (method === "POST" && pathname === "/api/hub/computers/enroll") {
      const forwardedFor = request.headers["x-forwarded-for"];
      const clientKey =
        (typeof forwardedFor === "string" ? forwardedFor.split(",")[0]?.trim() : undefined) ||
        request.socket.remoteAddress ||
        "unknown";
      const record = checkEnrollAttempts(clientKey);
      if (!record) {
        throw new HubError({
          code: "rate_limited",
          message: "请求过于频繁，请稍后重试",
        });
      }
      record();
      const { code } = await readBody(request, decodeComputerEnroll, 4 * 1024);
      return run(store.consumeComputerEnrollment(code));
    }

    if (method === "POST" && pathname === "/api/hub/auth/dev-session") {
      if (!allowDevAuth) throw new HubError({ code: "disabled", message: "开发登录未启用" });
      return run(store.devSession(await readBody(request, decodeDevSession)));
    }

    const token = bearerToken(request.headers.authorization);
    const userId = await authenticateToken(token, {
      refreshProfile: method === "GET" && pathname === "/api/hub/me",
      allowNodeScope: isNodeScopedHttpRoute(method, pathname),
    });
    if (method === "POST" && pathname === "/api/hub/logout") {
      await run(store.revokeSessionToken(token));
      sessionAuth.invalidateSessionHash(
        NodeCrypto.createHash("sha256").update(token).digest("hex"),
      );
      return { ok: true };
    }
    if (method === "POST" && pathname === "/api/hub/ws-ticket") {
      return run(store.issueWsTicket(token));
    }
    if (method === "GET" && pathname === "/api/hub/push/status") {
      return { apnsConfigured: push.configured, devices: await run(store.listPushDevices(userId)) };
    }
    if (pathname === "/api/hub/push/preferences") {
      if (method === "GET") return run(store.getPushPreferences(userId));
      if (method === "PATCH")
        return run(
          store.updatePushPreferences(userId, await readBody(request, decodePushPreferences)),
        );
    }
    if (method === "POST" && pathname === "/api/hub/push/devices") {
      const device = await run(
        store.registerPushDevice(userId, await readBody(request, decodePushDevice)),
      );
      return { device, apnsConfigured: push.configured };
    }
    const pushDevice = /^\/api\/hub\/push\/devices\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && pushDevice) {
      await run(store.unregisterPushDevice(userId, decodePushDeviceId(pushDevice[1]!)));
      return { ok: true };
    }
    if (pathname === "/api/hub/me") {
      if (method === "GET") return run(store.getUser(userId));
      if (method === "PATCH")
        return run(store.updateUserProfile(userId, await readBody(request, decodeProfile)));
    }
    if (method === "GET" && pathname === "/api/hub/computers") {
      return run(store.listComputers(userId));
    }
    if (method === "POST" && pathname === "/api/hub/computers/enrollments") {
      return run(store.createComputerEnrollment(userId));
    }
    if (method === "POST" && pathname === "/api/hub/computers/register") {
      const computer = await run(
        store.registerComputer(userId, await readBody(request, decodeComputerRegister)),
      );
      return { computer };
    }
    if (method === "GET" && pathname === "/api/hub/users") {
      const input = decodeUserList(Object.fromEntries(searchParams));
      return run(store.listUsers(userId, input));
    }
    if (method === "GET" && pathname === "/api/hub/agents") {
      const input = decodeAgentList(Object.fromEntries(searchParams));
      return run(store.listAgents(userId, input));
    }
    const collaborationRoute = /^\/api\/hub\/agents\/([^/]+)\/collaboration$/.exec(pathname);
    if (method === "POST" && collaborationRoute) {
      const { enabled } = await readBody(request, decodeCollaboration);
      return run(
        store.setAgentCollaboration(
          userId,
          decodeCollaborationInput({ agentId: collaborationRoute[1]!, enabled }),
        ),
      );
    }
    const agentRoute = /^\/api\/hub\/agents\/([^/]+)$/.exec(pathname);
    if (method === "GET" && agentRoute) {
      const { roomId: agentId } = decodeRoom({ roomId: agentRoute[1]! });
      return run(store.requireAgentOwner(userId, agentId));
    }

    // Agent 外派私聊：Owner 管理外派与读记录，同事可拒收某个 Agent 的外派。
    if (pathname === "/api/hub/outreaches") {
      if (method === "GET") return run(store.listOutreaches(userId));
      if (method === "POST") {
        const created = await run(
          store.createOutreach(userId, await readBody(request, decodeOutreachCreate)),
        );
        // 外派已建好，推送整理失败只记日志。
        const pushes = await run(
          store
            .outreachOpeningPushes(created.outreach)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("外派开场白推送整理失败", { error }).pipe(Effect.as([])),
              ),
            ),
        );
        for (const { userId: recipient, notice } of pushes) push.notify([recipient], notice);
        return created;
      }
    }
    // 托管值守（反向外派）：Owner 查询/开启/停止全局托管，同事可对单段接待点击「仅留言」。
    if (pathname === "/api/hub/custody") {
      if (method === "GET") return run(store.readCustody(userId));
      if (method === "POST") {
        return run(store.startCustody(userId, await readBody(request, decodeCustodyStart)));
      }
    }
    if (pathname === "/api/hub/custody/stop" && method === "POST") {
      return run(store.stopCustody(userId));
    }

    const outreachRoute =
      /^\/api\/hub\/outreaches\/([^/]+)(?:\/(messages|terminate|end|note-only|update))?$/.exec(
        pathname,
      );
    if (outreachRoute) {
      if (method === "GET" && outreachRoute[2] === "messages") {
        return run(
          store.readOutreachMessages(
            userId,
            decodeOutreachMessages({
              ...Object.fromEntries(searchParams),
              outreachId: outreachRoute[1]!,
            }),
          ),
        );
      }
      const { outreachId } = decodeOutreachId({ outreachId: outreachRoute[1]! });
      if (method === "GET" && outreachRoute[2] === undefined)
        return run(store.readOutreach(userId, outreachId));
      if (method === "POST" && outreachRoute[2] === "terminate") {
        const { result, pushes } = await run(store.terminateOutreach(userId, outreachId));
        for (const { userId: recipient, notice } of pushes) push.notify([recipient], notice);
        return result;
      }
      if (method === "POST" && outreachRoute[2] === "end") {
        const { result, pushes } = await run(store.endOutreachByTarget(userId, outreachId));
        for (const { userId: recipient, notice } of pushes) push.notify([recipient], notice);
        return result;
      }
      if (method === "POST" && outreachRoute[2] === "note-only") {
        return run(store.noteOnlyOutreach(userId, outreachId));
      }
      if (method === "POST" && outreachRoute[2] === "update") {
        return run(
          store.updateOutreach(userId, outreachId, await readBody(request, decodeOutreachUpdate)),
        );
      }
    }
    const outreachBlockRoute = /^\/api\/hub\/agents\/([^/]+)\/outreach-block$/.exec(pathname);
    if (outreachBlockRoute) {
      const { outreachId: agentId } = decodeOutreachId({ outreachId: outreachBlockRoute[1]! });
      if (method === "POST") {
        const { result, pushes } = await run(store.blockAgent(userId, agentId));
        for (const { userId: recipient, notice } of pushes) push.notify([recipient], notice);
        return result;
      }
      if (method === "DELETE") return run(store.unblockAgent(userId, agentId));
      if (method === "GET") return run(store.readAgentBlock(userId, agentId));
    }

    if (pathname === "/api/hub/rooms") {
      if (method === "GET") {
        const input = decodeRoomList(Object.fromEntries(searchParams));
        return run(store.listRooms(userId, input));
      }
      if (method === "POST") {
        const { room } = await run(
          store.createRoom(userId, await readBody(request, decodeRoomCreate)),
        );
        return { room };
      }
    }

    if (pathname === "/api/hub/owner-memory") {
      if (method === "GET") return run(store.readOwnerMemory(userId));
      if (method === "PUT") {
        return run(store.putOwnerMemory(userId, await readBody(request, decodeOwnerMemoryPut)));
      }
    }

    const prefsRoute = /^\/api\/hub\/rooms\/([^/]+)\/prefs$/.exec(pathname);
    if (method === "POST" && prefsRoute) {
      const body = await readBody(request, decodeRoomPrefsBody);
      return run(store.setRoomPrefs(userId, decodeRoomPrefs({ roomId: prefsRoute[1]!, ...body })));
    }
    const memberRemoval = /^\/api\/hub\/rooms\/([^/]+)\/members\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && memberRemoval) {
      return run(
        store.removeRoomMember(
          userId,
          decodeMemberRemove({
            roomId: memberRemoval[1]!,
            actorKind: memberRemoval[2]!,
            actorId: memberRemoval[3]!,
          }),
        ),
      );
    }

    const memoryRequestRoute = /^\/api\/hub\/rooms\/([^/]+)\/memory-requests(?:\/([^/]+))?$/.exec(
      pathname,
    );
    if (memoryRequestRoute) {
      const { roomId } = decodeRoom({ roomId: memoryRequestRoute[1]! });
      const requestId = memoryRequestRoute[2];
      if (method === "GET" && requestId === undefined) {
        return run(store.listRoomMemoryRequests(userId, roomId));
      }
      if (method === "POST" && requestId === undefined) {
        return run(
          store.createRoomMemoryRequest(
            userId,
            roomId,
            await readBody(request, decodeMemoryProposal),
          ),
        );
      }
      if (method === "POST" && requestId !== undefined) {
        return run(
          store.answerRoomMemoryRequest(
            userId,
            roomId,
            decodeRoom({ roomId: requestId }).roomId,
            await readBody(request, decodeMemoryAnswer),
          ),
        );
      }
    }

    const approvalRoute = /^\/api\/hub\/rooms\/([^/]+)\/approvals\/([^/]+)$/.exec(pathname);
    if (method === "POST" && approvalRoute) {
      const input = decodeApprovalInput({
        roomId: approvalRoute[1]!,
        approvalId: approvalRoute[2]!,
        ...(await readBody(request, decodeDecision)),
      });
      const { approval, taskRoom, outreachPushes } = await run(store.decideApproval(userId, input));
      for (const { userId: recipient, notice } of outreachPushes ?? []) {
        push.notify([recipient], notice);
      }
      return { approval, taskRoom };
    }

    const grantRevokeRoute = /^\/api\/hub\/rooms\/([^/]+)\/grant\/revoke$/.exec(pathname);
    if (method === "POST" && grantRevokeRoute) {
      const { roomId } = decodeRoom({ roomId: grantRevokeRoute[1]! });
      return run(store.revokeTaskGrant(userId, roomId));
    }

    const attachmentSendPath = /^\/api\/hub\/rooms\/([^/]+)\/attachment-messages$/.exec(pathname);
    if (method === "POST" && attachmentSendPath) {
      const sent = await run(
        store.sendAttachmentMessage(
          userId,
          await readAttachmentMessage(request, attachmentSendPath[1]!),
        ),
      );
      notifySendPushes(push, sent);
      return {
        message: sent.message,
        tasks: sent.existingTasks ?? (sent.tasks ?? []).map(({ room }) => room),
        approvals: sent.approvals ?? [],
      };
    }

    const roomRoute =
      /^\/api\/hub\/rooms\/([^/]+)(?:\/(join|members|members\/batch|messages|status|takeover|recap|reactions|memory))?$/.exec(
        pathname,
      );
    if (roomRoute) {
      const operation = roomRoute[2];
      if (method === "GET" && operation === "messages")
        return run(
          store.readRoomMessages(
            userId,
            decodeRoomMessages({
              ...Object.fromEntries(searchParams),
              roomId: roomRoute[1]!,
            }),
          ),
        );
      const { roomId } = decodeRoom({ roomId: roomRoute[1]! });
      if (method === "POST" && operation === "messages") {
        const input = await readBody(request, decodeRoomMessageSend);
        const sent = await run(
          store.writeMessage({
            type: "msg.send",
            roomId,
            senderId: userId,
            clientMsgId: input.clientMsgId,
            msgType: input.msgType ?? "text",
            body: input.body,
            ...(input.replyToSeq === undefined ? {} : { replyToSeq: input.replyToSeq }),
            ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
          }),
        );
        notifySendPushes(push, sent);
        return {
          message: sent.message,
          tasks: sent.existingTasks ?? (sent.tasks ?? []).map(({ room }) => room),
          approvals: sent.approvals ?? [],
        };
      }
      if (method === "POST" && operation === "reactions")
        return run(
          store.toggleReaction(
            { roomId, ...(await readBody(request, decodeReaction)) },
            { actorKind: "user", actorId: userId },
          ),
        );
      if (method === "POST" && operation === "recap")
        return run(
          store.postTaskRecap(userId, { roomId, ...(await readBody(request, decodeTaskRecap)) }),
        );
      if (method === "POST" && operation === "status") {
        const { room, completionPush } = await run(
          store.setTaskStatus(userId, { roomId, ...(await readBody(request, decodeTaskStatus)) }),
        );
        if (completionPush) push.notify(completionPush.userIds, completionPush.notice);
        return { room };
      }
      if (method === "POST" && operation === "takeover") {
        return run(
          store.takeoverTask(userId, { roomId, ...(await readBody(request, decodeTaskTakeover)) }),
        );
      }
      if (operation === "memory") {
        if (method === "GET") return run(store.readRoomMemory(userId, roomId));
        if (method === "PUT")
          return run(store.putRoomMemory(userId, roomId, await readBody(request, decodeMemoryPut)));
      }
      if (operation === undefined) {
        if (method === "GET") return run(store.readRoomDirectory(userId, roomId));
        if (method === "PATCH")
          return run(store.updateRoom(userId, roomId, await readBody(request, decodeRoomUpdate)));
        if (method === "DELETE") return run(store.dissolveRoom(userId, roomId));
      }
      if (method === "POST" && operation === "join") return run(store.joinRoom(userId, roomId));
      if (method === "POST" && operation === "members") {
        const { members, approvals, approvalPushes } = await run(
          store.addMembers(userId, roomId, [await readBody(request, decodeMemberAdd)]),
        );
        for (const item of approvalPushes) push.notify([item.userId], item.notice);
        return {
          ...(members[0] ? { member: members[0] } : {}),
          ...(approvals?.[0] ? { approval: approvals[0] } : {}),
        };
      }
      if (method === "POST" && operation === "members/batch") {
        const { members } = await readBody(request, decodeMembersAdd);
        const result = await run(store.addMembers(userId, roomId, members));
        for (const item of result.approvalPushes) push.notify([item.userId], item.notice);
        return {
          members: result.members,
          ...(result.approvals && result.approvals.length > 0
            ? { approvals: result.approvals }
            : {}),
        };
      }
    }
    throw new HubError({ code: "not_found", message: "找不到接口" });
  };

  const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const target = nodeRelayTarget(request.url ?? "");
    if (target) {
      const selection = await nodes.resolveRelay(target.nodeId, request.headers);
      const controller = new AbortController();
      response.once("close", () => controller.abort());
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > HUB_RELAY_BODY_MAX_BYTES) throw new NodeRelayError(413);
        chunks.push(chunk);
      }
      const requestBody = Buffer.concat(chunks, size);
      if (selection.kind === "peer") {
        await forwardPeerHttp(selection, request, response, requestBody, controller.signal);
        return;
      }
      await selection.relay.requestStream(
        {
          method: request.method!,
          path: target.path,
          ...(request.method === "GET" && isHubThreadSnapshotPath(target.path)
            ? { acknowledgeChunks: true as const }
            : {}),
          headers: relayRequestHeaders(request.headers),
          body: requestBody,
        },
        controller.signal,
        {
          onBuffered(result) {
            const body = Buffer.isBuffer(result.body)
              ? result.body
              : Buffer.from(result.body, "base64");
            if (body.length > HUB_RELAY_BODY_MAX_BYTES) throw new NodeRelayError(502);
            const headers = buildRelayResponseHeaders(target.path, result.headers);
            response.writeHead(result.status, headers).end(body);
          },
          onHead(head) {
            const headers = buildRelayResponseHeaders(target.path, head.headers);
            response.writeHead(head.status, headers);
            response.flushHeaders();
          },
          onChunk(chunk, written) {
            if (response.destroyed || response.writableEnded) return;
            const queuedBytes = response.writableLength + (response.socket?.writableLength ?? 0);
            if (queuedBytes + chunk.length > HUB_RELAY_STREAM_BUFFER_MAX_BYTES) {
              throw new NodeRelayError(502);
            }
            response.write(
              chunk,
              written &&
                ((error) => {
                  if (!error) written();
                }),
            );
          },
          onEnd(aborted) {
            if (response.destroyed || response.writableEnded) return;
            if (aborted) response.destroy();
            else response.end();
          },
        },
      );
      return;
    }
    const url = parseHubRequestUrl(request.url ?? "");
    if (!url) throw new HubError({ code: "not_found", message: "找不到接口" });
    if (!(await handleRedirectable(request, response, url))) {
      // 在进入 route() 执行任何副作用之前拒绝不可接受的表示协商。
      const preference = negotiateHttpEncodingPreference(request.headers["accept-encoding"]);
      if (!preference.identityAcceptable && !preference.encoding) {
        response.writeHead(406, {
          "cache-control": "no-store",
          vary: appendVaryAcceptEncoding(response),
          "content-length": "0",
        });
        response.end();
        return;
      }
      const isMutation = request.method !== "GET" && request.method !== "HEAD";
      if (!preference.identityAcceptable && !isMutation && isForcedCompressionOverloaded()) {
        response.writeHead(503, {
          "cache-control": "no-store",
          "retry-after": "1",
          vary: appendVaryAcceptEncoding(response),
          "content-length": "0",
        });
        response.end();
        return;
      }
      const releaseForcedSlot =
        !preference.identityAcceptable && isMutation ? reserveForcedCompressionSlot() : undefined;
      if (releaseForcedSlot === null) {
        response.writeHead(503, {
          "cache-control": "no-store",
          "retry-after": "1",
          vary: appendVaryAcceptEncoding(response),
          "content-length": "0",
        });
        response.end();
        return;
      }
      if (releaseForcedSlot) {
        response.once("close", releaseForcedSlot);
      }
      try {
        const result = await route(request, url);
        if (response.destroyed || response.writableEnded) return;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        await sendJsonResponse(request, response, JSON.stringify(result), undefined, {
          reservedForced: releaseForcedSlot !== undefined,
        });
      } finally {
        if (releaseForcedSlot) {
          response.removeListener("close", releaseForcedSlot);
          releaseForcedSlot();
        }
      }
    }
  };

  return (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      request.resume();
      const { status, ...body } = transportError(error, { method: request.method });
      void sendJsonResponse(request, response, JSON.stringify(body), status);
    });
  };
}
