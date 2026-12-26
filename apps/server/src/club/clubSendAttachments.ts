// @effect-diagnostics nodeBuiltinImport:off -- MCP 工具校验本机待发附件文件路径、真实路径边界与大小。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
} from "@t3tools/contracts";

import {
  containsDeliverableSecretContent,
  deliverableFileMimeType,
  hasSensitiveDeliverablePath,
  imageMimeType,
  isSensitiveDeliverableName,
  rewriteLocalReferences,
} from "./clubReplyAssets.ts";

export interface ResolvedClubSendAttachment {
  readonly path: string;
  readonly name: string;
  readonly mimeType: string;
}

const HUB_MESSAGE_MAX_ATTACHMENT_MB = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
const HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB = Math.round(
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024),
);

const SENSITIVE_SYSTEM_ROOTS = [
  "/etc",
  "/private/etc",
  "/var/db",
  "/private/var/db",
  "/proc",
  "/sys",
  "/root",
  "/System",
] as const;

const SENSITIVE_HOME_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".env",
  NodePath.join(".config", "gh"),
  NodePath.join(".config", "gcloud"),
  ".azure",
  NodePath.join("Library", "Keychains"),
  NodePath.join(".club", "userdata", "secrets"),
  NodePath.join(".t3", "userdata", "secrets"),
] as const;

function sanitizeAttachmentName(filePath: string): string {
  const base = NodePath.basename(filePath)
    .replace(/[\\/\p{Cc}]/gu, "_")
    .trim()
    .slice(0, 255);
  return base.length > 0 ? base : "attachment";
}

function isFilesystemRoot(candidate: string): boolean {
  const resolved = NodePath.resolve(candidate);
  return NodePath.parse(resolved).root === resolved;
}

function isWithinOrEqual(candidate: string, root: string): boolean {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

function isStrictlyWithin(candidate: string, root: string): boolean {
  const relative = NodePath.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

function expandLocalFilePath(raw: string, homeDir: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\p{Cc}/u.test(trimmed)) return null;
  let candidate = trimmed;
  if (candidate.startsWith("file://")) {
    try {
      candidate = NodeURL.fileURLToPath(candidate);
    } catch {
      return null;
    }
  } else if (candidate === "~" || candidate.startsWith("~/")) {
    candidate = NodePath.join(homeDir, candidate.slice(2));
  }
  if (!NodePath.isAbsolute(candidate)) return null;
  return NodePath.resolve(candidate);
}

/** 构造 `club_send_message` 允许外发本机附件的默认授权目录集合（当前工作区、项目根目录、Club 产物目录与系统临时目录）。 */
export function defaultClubSendAllowedRoots(input: {
  readonly worktreePath?: string | null | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly browserArtifactsDir?: string | null | undefined;
  readonly tmpDir?: string | null | undefined;
}): ReadonlyArray<string> {
  const candidates = [
    input.worktreePath,
    input.projectRoot,
    input.attachmentsDir,
    input.browserArtifactsDir,
    input.tmpDir === undefined ? NodeOS.tmpdir() : input.tmpDir,
  ];
  return candidates.filter(
    (dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
  );
}

async function resolveSensitivePrefixes(homeDir: string): Promise<ReadonlyArray<string>> {
  const homeVariants = new Set<string>([NodePath.resolve(homeDir)]);
  try {
    homeVariants.add(await NodeFSP.realpath(homeDir));
  } catch {
    // homeDir 可能在单测里为虚拟路径，保留词法路径即可。
  }
  const prefixes = new Set<string>(SENSITIVE_SYSTEM_ROOTS.map((dir) => NodePath.resolve(dir)));
  for (const base of homeVariants) {
    for (const sub of SENSITIVE_HOME_SUBPATHS) {
      prefixes.add(NodePath.resolve(base, sub));
    }
  }
  return [...prefixes];
}

function matchesSensitivePrefix(
  candidate: string,
  sensitivePrefixes: ReadonlyArray<string>,
): boolean {
  return sensitivePrefixes.some((prefix) => isWithinOrEqual(candidate, prefix));
}

async function canonicalizeAllowedRoots(
  roots: ReadonlyArray<string>,
  homeDir: string,
  sensitivePrefixes: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const homeResolved = NodePath.resolve(homeDir);
  let homeReal = homeResolved;
  try {
    homeReal = await NodeFSP.realpath(homeResolved);
  } catch {
    // ignore
  }
  const resolvedRoots = new Set<string>();
  for (const root of roots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    let realRoot: string;
    try {
      realRoot = await NodeFSP.realpath(NodePath.resolve(trimmed));
    } catch {
      continue;
    }
    if (isFilesystemRoot(realRoot)) continue;
    if (realRoot === homeResolved || realRoot === homeReal) continue;
    if (matchesSensitivePrefix(realRoot, sensitivePrefixes)) continue;
    resolvedRoots.add(realRoot);
  }
  return [...resolvedRoots];
}

function findContainingRoot(
  realFile: string,
  canonicalRoots: ReadonlyArray<string>,
): string | null {
  let matched: string | null = null;
  for (const root of canonicalRoots) {
    if (!isStrictlyWithin(realFile, root)) continue;
    if (matched === null || root.length > matched.length) {
      matched = root;
    }
  }
  return matched;
}

/**
 * 校验 `club_send_message` 的本机附件：经 `realpath` 严格限定在 `allowedRoots` 内，
 * 拒绝敏感路径/凭据、非白名单类型及含密钥文本；按需自动提取授权目录内的 Markdown 图片并脱敏路径。
 */
export async function resolveClubSendAttachments(input: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<string> | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly allowAutoExtract?: boolean | undefined;
  readonly homeDir?: string | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly text: string;
      readonly attachments: ReadonlyArray<ResolvedClubSendAttachment>;
    }
  | { readonly ok: false; readonly message: string }
> {
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const sensitivePrefixes = await resolveSensitivePrefixes(homeDir);
  const canonicalRoots = await canonicalizeAllowedRoots(
    input.allowedRoots,
    homeDir,
    sensitivePrefixes,
  );
  const resolved: ResolvedClubSendAttachment[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;

  for (const rawPath of input.attachments ?? []) {
    if (resolved.length >= HUB_MESSAGE_MAX_ATTACHMENTS) {
      return {
        ok: false,
        message: `单条消息最多附带 ${HUB_MESSAGE_MAX_ATTACHMENTS} 个附件。`,
      };
    }
    const fullPath = expandLocalFilePath(rawPath, homeDir);
    if (fullPath === null) {
      return {
        ok: false,
        message: `附件路径必须是本机绝对路径（支持 ~/ 与 file://）：${rawPath}`,
      };
    }
    if (matchesSensitivePrefix(fullPath, sensitivePrefixes)) {
      return {
        ok: false,
        message: `禁止外发敏感目录或凭据文件：${rawPath}`,
      };
    }
    let realPath: string;
    try {
      realPath = await NodeFSP.realpath(fullPath);
    } catch {
      return { ok: false, message: `找不到要发送的附件文件：${rawPath}` };
    }
    if (matchesSensitivePrefix(realPath, sensitivePrefixes)) {
      return {
        ok: false,
        message: `禁止外发敏感目录或凭据文件：${rawPath}`,
      };
    }
    const matchedRoot = findContainingRoot(realPath, canonicalRoots);
    if (matchedRoot === null) {
      return {
        ok: false,
        message: `附件不在当前会话授权目录（工作区、临时目录或产物目录）内，已拒绝外发：${rawPath}`,
      };
    }
    const relativePath = NodePath.relative(matchedRoot, realPath);
    const resolvedBaseName = NodePath.basename(realPath);
    if (hasSensitiveDeliverablePath(relativePath) || isSensitiveDeliverableName(resolvedBaseName)) {
      return {
        ok: false,
        message: `禁止外发隐藏或疑似包含凭据/密钥的文件：${rawPath}`,
      };
    }
    const mimeType = imageMimeType(realPath) ?? deliverableFileMimeType(realPath);
    if (!mimeType) {
      return {
        ok: false,
        message: `不支持发送该类型的本机附件（仅允许常见图片、文档与音视频）：${rawPath}`,
      };
    }
    if (seenPaths.has(realPath)) continue;
    let stat;
    try {
      stat = await NodeFSP.stat(realPath);
    } catch {
      return { ok: false, message: `找不到要发送的附件文件：${rawPath}` };
    }
    if (!stat.isFile()) {
      return { ok: false, message: `附件路径不是普通文件：${rawPath}` };
    }
    if (stat.size <= 0) {
      return { ok: false, message: `不能发送空文件：${rawPath}` };
    }
    if (stat.size > HUB_MESSAGE_MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        message: `单个附件不能超过 ${HUB_MESSAGE_MAX_ATTACHMENT_MB}MB：${rawPath}`,
      };
    }
    if (totalBytes + stat.size > HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES) {
      return {
        ok: false,
        message: `单条消息所有附件总大小不能超过 ${HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB}MB。`,
      };
    }
    if (mimeType.startsWith("text/")) {
      let bytes: Buffer;
      try {
        bytes = await NodeFSP.readFile(realPath);
      } catch {
        return { ok: false, message: `无法读取要发送的附件文件：${rawPath}` };
      }
      if (containsDeliverableSecretContent(mimeType, bytes)) {
        return {
          ok: false,
          message: `附件内容疑似包含私钥、云密钥或令牌，已拒绝外发：${rawPath}`,
        };
      }
    }
    const name = sanitizeAttachmentName(realPath);
    seenPaths.add(realPath);
    totalBytes += stat.size;
    resolved.push({
      path: realPath,
      name,
      mimeType,
    });
  }

  const rewritten = rewriteLocalReferences(input.text, homeDir);
  if (input.allowAutoExtract !== false && canonicalRoots.length > 0) {
    for (const image of rewritten.images) {
      if (resolved.length >= HUB_MESSAGE_MAX_ATTACHMENTS) break;
      const expanded = expandLocalFilePath(image.path, homeDir);
      if (expanded === null || matchesSensitivePrefix(expanded, sensitivePrefixes)) continue;
      let realPath: string;
      try {
        realPath = await NodeFSP.realpath(expanded);
      } catch {
        continue;
      }
      if (matchesSensitivePrefix(realPath, sensitivePrefixes)) continue;
      const matchedRoot = findContainingRoot(realPath, canonicalRoots);
      if (matchedRoot === null) continue;
      const relativePath = NodePath.relative(matchedRoot, realPath);
      const resolvedBaseName = NodePath.basename(realPath);
      if (
        hasSensitiveDeliverablePath(relativePath) ||
        isSensitiveDeliverableName(resolvedBaseName)
      ) {
        continue;
      }
      const mimeType = imageMimeType(realPath);
      if (!mimeType || seenPaths.has(realPath)) continue;
      try {
        const stat = await NodeFSP.stat(realPath);
        if (
          !stat.isFile() ||
          stat.size <= 0 ||
          stat.size > HUB_MESSAGE_MAX_ATTACHMENT_BYTES ||
          totalBytes + stat.size > HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
        ) {
          continue;
        }
        const name = sanitizeAttachmentName(realPath);
        seenPaths.add(realPath);
        totalBytes += stat.size;
        resolved.push({
          path: realPath,
          name,
          mimeType,
        });
      } catch {
        // 正文里引用的本机图片不存在或无法读取时跳过，保留已脱敏文本。
      }
    }
  }

  return { ok: true, text: rewritten.text, attachments: resolved };
}
