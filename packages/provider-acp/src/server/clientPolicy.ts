// @effect-diagnostics nodeBuiltinImport:off
import type { RuntimeMode } from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AcpRuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveAcpPermissionPath(path: string, cwd: string | null): string | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (NodePath.isAbsolute(trimmed)) return trimmed;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(NodePath.sep) ? "" : NodePath.sep}${trimmed}`;
}

function acpPathIsWithinRoot(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

// Canonicalize existing ancestors for symlink-aware checks of new paths; fail closed on errors.
function acpCanonicalPathForContainment(path: string): string | undefined {
  // realpath must resolve symlinks before ..; lexical normalization can hide traversal.
  let candidate = path;
  const missingSuffix: Array<string> = [];

  while (true) {
    try {
      return NodePath.resolve(NodeFS.realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    try {
      NodeFS.lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    const parent = NodePath.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(NodePath.basename(candidate));
    candidate = parent;
  }
}

interface AcpPolicyOperation {
  readonly kind: string | null | undefined;
  readonly locations: ReadonlyArray<{ readonly path: string }> | null | undefined;
}

function acpPolicyRequiresApproval(runtimePolicy: AcpRuntimePolicy): boolean {
  return runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "approval-required"
    : runtimePolicy.approvalPolicy !== "never";
}

function isAcpReadKind(toolKind: string): boolean {
  return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

const ACP_SENSITIVE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
]);

const ACP_ALLOWED_ENV_TEMPLATES: ReadonlySet<string> = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

function acpPathIsSensitive(path: string): boolean {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  for (let index = 0; index < segments.length; index += 1) {
    const lower = segments[index]!.toLowerCase();
    if (ACP_SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
    if (lower === "library" && segments[index + 1]?.toLowerCase() === "keychains") {
      return true;
    }
    if ((lower === ".env" || lower.startsWith(".env.")) && !ACP_ALLOWED_ENV_TEMPLATES.has(lower)) {
      return true;
    }
  }
  return false;
}

function acpWorkspaceAllowedRoots(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
): { readonly cwd: string | null; readonly roots: ReadonlyArray<string> } {
  const cwd =
    typeof runtimePolicy.cwd === "string" && runtimePolicy.cwd.trim().length > 0
      ? (resolveAcpPermissionPath(runtimePolicy.cwd, process.cwd()) ?? null)
      : null;
  const roots: Array<string> = [];
  if (cwd !== null) {
    const canonicalCwd = acpCanonicalPathForContainment(cwd);
    if (canonicalCwd !== undefined) roots.push(canonicalCwd);
  }
  const writableRoots = sandboxPolicy.writableRoots;
  if (Array.isArray(writableRoots)) {
    for (const writableRoot of writableRoots) {
      if (typeof writableRoot !== "string") continue;
      const resolved = resolveAcpPermissionPath(writableRoot, cwd);
      if (resolved === undefined) continue;
      const canonicalRoot = acpCanonicalPathForContainment(resolved);
      if (canonicalRoot !== undefined) roots.push(canonicalRoot);
    }
  }
  return { cwd, roots };
}

function acpLocationsWithinWorkspace(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  locations: ReadonlyArray<{ readonly path: string }>,
): boolean {
  const { cwd, roots } = acpWorkspaceAllowedRoots(runtimePolicy, sandboxPolicy);
  if (roots.length === 0) return false;
  for (const location of locations) {
    const resolved = resolveAcpPermissionPath(location.path, cwd);
    const canonicalPath =
      resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
    if (
      canonicalPath === undefined ||
      acpPathIsSensitive(location.path) ||
      acpPathIsSensitive(canonicalPath) ||
      !roots.some((root) => acpPathIsWithinRoot(canonicalPath, root))
    ) {
      return false;
    }
  }
  return true;
}

/** Reads never ask; `workspaceWrite` still blocks out-of-workspace and sensitive-path locations. */
function acpReadDisposition(
  runtimePolicy: AcpRuntimePolicy,
  locations: AcpPolicyOperation["locations"],
): "allow" | "deny" {
  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  switch (sandboxPolicy?.type) {
    case undefined:
    case "readOnly":
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    case "workspaceWrite":
      if (locations !== undefined && locations !== null && locations.length > 0) {
        return acpLocationsWithinWorkspace(runtimePolicy, sandboxPolicy, locations)
          ? "allow"
          : "deny";
      }
      return "allow";
    default:
      return "deny";
  }
}

function acpWorkspaceWriteAllowsMutation(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  locations: AcpPolicyOperation["locations"],
): boolean {
  if (locations === undefined || locations === null || locations.length === 0) {
    return false;
  }
  return acpLocationsWithinWorkspace(runtimePolicy, sandboxPolicy, locations);
}

function acpOperationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): AcpPermissionDisposition {
  const toolKind = operation.kind ?? "other";
  if (isAcpReadKind(toolKind)) {
    return acpReadDisposition(runtimePolicy, operation.locations);
  }
  if (acpPolicyRequiresApproval(runtimePolicy)) {
    return "ask";
  }

  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  switch (sandboxPolicy?.type) {
    case "readOnly":
      return "deny";
    case "workspaceWrite":
      if (isAcpMutationKind(toolKind)) {
        return acpWorkspaceWriteAllowsMutation(
          runtimePolicy,
          sandboxPolicy ?? {},
          operation.locations,
        )
          ? "allow"
          : "deny";
      }
      return "deny";
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    case undefined:
      if (runtimePolicy.runtimeMode === "approval-required") return "deny";
      if (
        runtimePolicy.runtimeMode === "auto-accept-edits" &&
        runtimePolicy.approvalPolicy === undefined &&
        !isAcpMutationKind(toolKind)
      ) {
        return "ask";
      }
      return "allow";
    default:
      return "deny";
  }
}

function isAcpMutationKind(toolKind: string): boolean {
  return toolKind === "edit" || toolKind === "delete" || toolKind === "move";
}

export function acpPermissionDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, {
    kind: request.toolCall.kind,
    locations: request.toolCall.locations,
  });
}

export function acpMcpToolApprovalElicitationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.CreateElicitationRequest,
  nativeRequestId?: string,
): "ask" | "allow" | undefined {
  if (
    request.mode !== "form" ||
    (unknownRecord(request._meta)?.codex_approval_kind !== "mcp_tool_call" &&
      nativeRequestId?.startsWith("mcp_tool_call_approval_") !== true)
  ) {
    return undefined;
  }
  // T3's authenticated MCP endpoint enforces scope; only explicit approval mode needs a user prompt.
  return acpPolicyRequiresApproval(runtimePolicy) ? "ask" : "allow";
}

export function acpClientExecuteDisposition(
  runtimePolicy: AcpRuntimePolicy,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, { kind: "execute", locations: undefined });
}

export interface AcpGrantScope {
  readonly sessionId?: string;
  readonly runtimeMode?: RuntimeMode;
}

export interface AcpApprovalGrantInput extends AcpGrantScope {
  /** The approved request's ACP tool kind, after ID-only requests take their tracked call's kind. */
  readonly toolKind: string;
  readonly scope: "session" | "turn";
  readonly turnKey: string;
}

export interface AcpSessionPermissionCheck extends AcpGrantScope {
  readonly toolKind: string;
}

export interface AcpClientPolicyGrants {
  readonly recordApproval: (input: AcpApprovalGrantInput) => void;
  readonly allowsExecute: (turnKey: string | null, scope?: AcpGrantScope) => boolean;
  readonly allowsSessionPermission: (input: AcpSessionPermissionCheck) => boolean;
  readonly clearSession: () => void;
}

const DEFAULT_SESSION_KEY = "";

/** ACP cannot link commands to terminals; approved execute requests grant execution for the turn or accepted session. */
export function makeAcpClientPolicyGrants(): AcpClientPolicyGrants {
  let sessionRuntimeMode: RuntimeMode | undefined;
  const sessionKindsBySession = new Map<string, Set<string>>();
  let turnExecute: { readonly turnKey: string; readonly sessionId: string } | null = null;
  const sessionKey = (sessionId: string | undefined) => sessionId ?? DEFAULT_SESSION_KEY;

  return {
    recordApproval: (input) => {
      const key = sessionKey(input.sessionId);
      if (input.scope === "session") {
        // Missing/unrecognised tool kinds must never coalesce into a cross-tool session grant.
        if (input.toolKind === "unknown") return;
        if (sessionKindsBySession.size > 0 && sessionRuntimeMode !== input.runtimeMode) {
          sessionKindsBySession.clear();
        }
        sessionRuntimeMode = input.runtimeMode;
        let kinds = sessionKindsBySession.get(key);
        if (kinds === undefined) {
          kinds = new Set<string>();
          sessionKindsBySession.set(key, kinds);
        }
        kinds.add(input.toolKind);
      } else if (input.toolKind === "execute") {
        // Other kinds also show as command cards, but approving them must not open terminals.
        turnExecute = { turnKey: input.turnKey, sessionId: key };
      }
    },
    allowsExecute: (turnKey, scope) => {
      const key = sessionKey(scope?.sessionId);
      const sessionAllows =
        (scope === undefined || sessionRuntimeMode === scope.runtimeMode) &&
        sessionKindsBySession.get(key)?.has("execute") === true;
      const turnAllows =
        turnKey !== null &&
        turnExecute !== null &&
        turnExecute.turnKey === turnKey &&
        turnExecute.sessionId === key;
      return sessionAllows || turnAllows;
    },
    allowsSessionPermission: (input) =>
      input.toolKind !== "unknown" &&
      sessionRuntimeMode === input.runtimeMode &&
      sessionKindsBySession.get(sessionKey(input.sessionId))?.has(input.toolKind) === true,
    clearSession: () => {
      sessionKindsBySession.clear();
      sessionRuntimeMode = undefined;
      turnExecute = null;
    },
  };
}
