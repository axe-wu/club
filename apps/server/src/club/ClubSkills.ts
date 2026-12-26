// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto, node:fs/promises, node:os, and node:path for strict lstat/realpath security checks during skill packaging and installation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ChatAttachmentId,
  CLUB_SKILL_ARCHIVE_MAX_BYTES,
  CLUB_SKILL_MAX_FILES,
  CLUB_SKILL_SINGLE_FILE_MAX_BYTES,
  CLUB_SKILL_UNCOMPRESSED_MAX_BYTES,
  type ClubSkillDeliverToAgentInput,
  type ClubSkillDeliverToAgentResult,
  ClubSkillError,
  type ClubSkillInstallInput,
  type ClubSkillInstallResult,
  type ClubSkillPackageInput,
  type ClubSkillPackageResult,
  type ClubSkillReadDetailInput,
  type ClubSkillReadDetailResult,
  CommandId,
  MessageId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  attachmentFileExtension,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
  parseAttachmentUuid,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { openClubDirectMessage } from "./ClubDirectMessages.ts";
import {
  enrichProviderSkillsUpdatedAt,
  isExcludedSkillSegment,
  resolveSkillDirFromPath,
} from "./ClubSkillMetadata.ts";
import {
  decodeSkillZip,
  encodeSkillZip,
  type SkillZipEntry,
  validateSafeSkillRelativePath,
} from "./ClubSkillZip.ts";

export { enrichProviderSkillsUpdatedAt, isExcludedSkillSegment };

const MAX_SKILL_MARKDOWN_READ_BYTES = 512 * 1024;

function sanitizeSkillSlug(raw: string): string {
  const normalized = raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\.skill\.zip$/iu, "")
    .replace(/\.zip$/iu, "")
    .replace(/[^a-z0-9-_]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (normalized && /^[a-z0-9][a-z0-9-_]{0,63}$/iu.test(normalized)) {
    return normalized;
  }
  return "shared-skill";
}

function parseSimpleFrontmatter(markdown: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const body = match[1] ?? "";
  let name: string | undefined;
  let description: string | undefined;
  for (const line of body.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const rawValue = line.slice(colon + 1).trim();
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    if (!unquoted) continue;
    if (key === "name" && name === undefined) name = unquoted.slice(0, 128);
    if (key === "description" && description === undefined) description = unquoted.slice(0, 2048);
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

const isClubSkillError = Schema.is(ClubSkillError);

function formatEpochIso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

/** Checks whether a requested skill path matches a skill discovered by the server's providers. */
export function isPathWithinDiscoveredSkills(
  requestedPath: string,
  providers: ReadonlyArray<Pick<ServerProvider, "skills" | "workspaceSnapshots">>,
): boolean {
  const requestedDir = resolveSkillDirFromPath(requestedPath);
  if (!requestedDir) return false;
  for (const provider of providers) {
    for (const skill of provider.skills) {
      const candidateDir = resolveSkillDirFromPath(skill.path);
      if (candidateDir && candidateDir === requestedDir) return true;
    }
    for (const snapshot of provider.workspaceSnapshots ?? []) {
      for (const skill of snapshot.skills) {
        const candidateDir = resolveSkillDirFromPath(skill.path);
        if (candidateDir && candidateDir === requestedDir) return true;
      }
    }
  }
  return false;
}

async function resolveVerifiedSkillRoot(rawPath: string): Promise<{
  readonly rootRealPath: string;
  readonly skillMdPath: string;
}> {
  const dir = resolveSkillDirFromPath(rawPath);
  if (!dir) {
    throw new ClubSkillError({
      code: "not_found",
      message: "找不到对应的本地 Skill 目录。",
    });
  }
  let rootRealPath: string;
  try {
    rootRealPath = await NodeFSP.realpath(dir);
    const stat = await NodeFSP.stat(rootRealPath);
    if (!stat.isDirectory()) {
      throw new ClubSkillError({
        code: "not_found",
        message: "Skill 路径不是有效目录。",
      });
    }
  } catch (error) {
    if (isClubSkillError(error)) throw error;
    throw new ClubSkillError({
      code: "not_found",
      message: "找不到对应的本地 Skill 目录。",
    });
  }

  // Must contain a regular SKILL.md inside the skill root.
  const skillMdPath = NodePath.join(rootRealPath, "SKILL.md");
  try {
    const mdStat = await NodeFSP.lstat(skillMdPath);
    if (!mdStat.isFile() || mdStat.isSymbolicLink()) {
      throw new ClubSkillError({
        code: "invalid_request",
        message: "该目录缺少有效的 SKILL.md 文件。",
      });
    }
  } catch (error) {
    if (isClubSkillError(error)) throw error;
    throw new ClubSkillError({
      code: "invalid_request",
      message: "该目录缺少 SKILL.md 文件，无法作为 Skill 读取或分享。",
    });
  }

  return { rootRealPath, skillMdPath };
}

async function collectSkillFiles(rootRealPath: string): Promise<{
  readonly entries: SkillZipEntry[];
  readonly totalBytes: number;
  readonly latestMtimeMs: number;
}> {
  const entries: SkillZipEntry[] = [];
  let totalBytes = 0;
  let latestMtimeMs = 0;

  const visit = async (currentDir: string, relativePrefix: string): Promise<void> => {
    const dirEntries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((left, right) => left.name.localeCompare(right.name));

    for (const dirent of dirEntries) {
      if (isExcludedSkillSegment(dirent.name)) continue;
      const fullPath = NodePath.join(currentDir, dirent.name);
      const lstat = await NodeFSP.lstat(fullPath);
      if (lstat.isSymbolicLink()) continue;

      const resolvedChild = await NodeFSP.realpath(fullPath);
      const relativeFromRoot = NodePath.relative(rootRealPath, resolvedChild);
      if (
        !relativeFromRoot ||
        relativeFromRoot.startsWith("..") ||
        NodePath.isAbsolute(relativeFromRoot)
      ) {
        continue;
      }

      const relPosix = relativePrefix ? `${relativePrefix}/${dirent.name}` : dirent.name;
      if (!validateSafeSkillRelativePath(relPosix)) continue;

      if (lstat.mtimeMs > latestMtimeMs) latestMtimeMs = lstat.mtimeMs;

      if (lstat.isDirectory()) {
        await visit(fullPath, relPosix);
        continue;
      }
      if (!lstat.isFile()) continue;

      if (entries.length >= CLUB_SKILL_MAX_FILES) {
        throw new ClubSkillError({
          code: "too_large",
          message: `Skill 文件数量超出限制（最多 ${CLUB_SKILL_MAX_FILES} 个文件）。`,
        });
      }
      if (lstat.size > CLUB_SKILL_SINGLE_FILE_MAX_BYTES) {
        throw new ClubSkillError({
          code: "too_large",
          message: `Skill 中文件 ${relPosix} 超过单文件大小上限（2 MB）。`,
        });
      }

      const content = new Uint8Array(await NodeFSP.readFile(fullPath));
      if (content.byteLength > CLUB_SKILL_SINGLE_FILE_MAX_BYTES) {
        throw new ClubSkillError({
          code: "too_large",
          message: `Skill 中文件 ${relPosix} 超过单文件大小上限（2 MB）。`,
        });
      }
      totalBytes += content.byteLength;
      if (totalBytes > CLUB_SKILL_UNCOMPRESSED_MAX_BYTES) {
        throw new ClubSkillError({
          code: "too_large",
          message: "Skill 目录总大小超过上限（8 MB）。",
        });
      }
      entries.push({ path: relPosix, bytes: content });
    }
  };

  await visit(rootRealPath, "");
  entries.sort((left, right) => {
    if (left.path === "SKILL.md") return -1;
    if (right.path === "SKILL.md") return 1;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
  return { entries, totalBytes, latestMtimeMs };
}

export async function readSkillDetail(
  input: ClubSkillReadDetailInput,
): Promise<ClubSkillReadDetailResult> {
  const { rootRealPath, skillMdPath } = await resolveVerifiedSkillRoot(input.path);
  const mdStat = await NodeFSP.lstat(skillMdPath);
  if (mdStat.size > MAX_SKILL_MARKDOWN_READ_BYTES) {
    throw new ClubSkillError({
      code: "too_large",
      message: "SKILL.md 文件过大，无法预览。",
    });
  }
  const markdown = await NodeFSP.readFile(skillMdPath, "utf8");
  const frontmatter = parseSimpleFrontmatter(markdown);
  const { entries, totalBytes, latestMtimeMs } = await collectSkillFiles(rootRealPath);
  const fallbackName = NodePath.basename(rootRealPath);
  const skillName = frontmatter.name ?? fallbackName;

  return {
    skillName,
    ...(frontmatter.description ? { description: frontmatter.description } : {}),
    markdown,
    files: entries.map((entry) => entry.path),
    totalSizeBytes: totalBytes,
    ...(latestMtimeMs > 0 ? { updatedAt: formatEpochIso(latestMtimeMs) } : {}),
  };
}

export async function packageSkillDirectory(
  input: ClubSkillPackageInput,
): Promise<ClubSkillPackageResult> {
  const { rootRealPath, skillMdPath } = await resolveVerifiedSkillRoot(input.path);
  const { entries } = await collectSkillFiles(rootRealPath);
  if (!entries.some((entry) => entry.path === "SKILL.md")) {
    throw new ClubSkillError({
      code: "invalid_request",
      message: "Skill 打包结果缺少 SKILL.md。",
    });
  }
  const markdown = await NodeFSP.readFile(skillMdPath, "utf8");
  const frontmatter = parseSimpleFrontmatter(markdown);
  const skillName = input.skillName?.trim() || frontmatter.name || NodePath.basename(rootRealPath);
  const displayName = input.displayName?.trim() || undefined;
  const description = input.description?.trim() || frontmatter.description || undefined;
  const archiveBytes = encodeSkillZip(entries);
  if (archiveBytes.byteLength > CLUB_SKILL_ARCHIVE_MAX_BYTES) {
    throw new ClubSkillError({
      code: "too_large",
      message: "Skill 打包后体积超过 5 MB 上限。",
    });
  }
  const slug = sanitizeSkillSlug(skillName);
  return {
    skillName,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    archiveName: `${slug}.skill.zip`,
    archiveBase64: Buffer.from(archiveBytes).toString("base64"),
    sizeBytes: archiveBytes.byteLength,
    fileCount: entries.length,
    files: entries.map((entry) => entry.path),
  };
}

/** Normalizes archive entries: strips a single shared top-level folder when SKILL.md lives inside it. */
function normalizeSkillArchiveEntries(
  entries: ReadonlyArray<SkillZipEntry>,
): ReadonlyArray<SkillZipEntry> {
  if (entries.length === 0) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "Skill 压缩包为空。",
    });
  }
  let normalized = entries;
  if (!entries.some((entry) => entry.path === "SKILL.md")) {
    const topFolders = new Set(entries.map((entry) => entry.path.split("/", 1)[0]));
    if (topFolders.size === 1) {
      const prefix = `${[...topFolders][0]}/`;
      const stripped = entries.map((entry) => ({
        path: entry.path.slice(prefix.length),
        bytes: entry.bytes,
      }));
      if (
        stripped.every((entry) => validateSafeSkillRelativePath(entry.path) !== null) &&
        stripped.some((entry) => entry.path === "SKILL.md")
      ) {
        normalized = stripped;
      }
    }
  }
  if (!normalized.some((entry) => entry.path === "SKILL.md")) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "Skill 压缩包缺少根目录 SKILL.md。",
    });
  }
  for (const entry of normalized) {
    const segments = entry.path.split("/");
    if (segments.some(isExcludedSkillSegment)) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 压缩包包含受限文件：${entry.path}`,
      });
    }
  }
  return normalized;
}

function defaultClubSkillsInstallRoot(): string {
  const override = process.env.CLUB_SKILLS_DIR?.trim();
  if (override) return NodePath.resolve(override);
  return NodePath.join(NodeOS.homedir(), ".agents", "skills");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function findAvailableSlug(roots: ReadonlyArray<string>, baseSlug: string): Promise<string> {
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${baseSlug.slice(0, 58)}-${suffix}`;
    const checks = await Promise.all(
      roots.map((root) => pathExists(NodePath.join(root, candidate))),
    );
    if (checks.every((exists) => !exists)) {
      return candidate;
    }
  }
  return `${baseSlug.slice(0, 50)}-${NodeCrypto.randomUUID().slice(0, 8)}`;
}

async function writeEntriesAtomically(
  installRoot: string,
  slug: string,
  entries: ReadonlyArray<SkillZipEntry>,
  overwrite: boolean,
): Promise<string> {
  await NodeFSP.mkdir(installRoot, { recursive: true });
  const installRootReal = await NodeFSP.realpath(installRoot);
  const targetDir = NodePath.join(installRootReal, slug);
  if (NodePath.dirname(targetDir) !== installRootReal) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "非法的 Skill 安装目标路径。",
    });
  }
  const stagingDir = NodePath.join(
    installRootReal,
    `.tmp-install-${slug}-${NodeCrypto.randomUUID().slice(0, 12)}`,
  );
  let backupDir: string | null = null;
  await NodeFSP.mkdir(stagingDir, { recursive: true });
  try {
    for (const entry of entries) {
      const safePath = validateSafeSkillRelativePath(entry.path);
      if (!safePath) {
        throw new ClubSkillError({
          code: "unsafe_archive",
          message: `非法文件路径：${entry.path}`,
        });
      }
      const destFile = NodePath.resolve(stagingDir, safePath);
      const relative = NodePath.relative(stagingDir, destFile);
      if (!relative || relative.startsWith("..") || NodePath.isAbsolute(relative)) {
        throw new ClubSkillError({
          code: "unsafe_archive",
          message: `检测到路径穿越：${entry.path}`,
        });
      }
      await NodeFSP.mkdir(NodePath.dirname(destFile), { recursive: true });
      await NodeFSP.writeFile(destFile, entry.bytes, { mode: 0o644, flag: "wx" });
    }

    if (overwrite && (await pathExists(targetDir))) {
      backupDir = NodePath.join(
        installRootReal,
        `.tmp-backup-${slug}-${NodeCrypto.randomUUID().slice(0, 12)}`,
      );
      await NodeFSP.rename(targetDir, backupDir);
    }
    await NodeFSP.rename(stagingDir, targetDir);
    if (backupDir) {
      await NodeFSP.rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return targetDir;
  } catch (error) {
    if (backupDir && !(await pathExists(targetDir))) {
      await NodeFSP.rename(backupDir, targetDir).catch(() => undefined);
    }
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function installSkillArchive(
  input: ClubSkillInstallInput,
  options?: {
    readonly installRoot?: string;
    readonly mirrorClaudeRoot?: string | null;
  },
): Promise<ClubSkillInstallResult> {
  const archiveBytes = new Uint8Array(Buffer.from(input.archiveBase64, "base64"));
  const decodedEntries = decodeSkillZip(archiveBytes);
  const entries = normalizeSkillArchiveEntries(decodedEntries);
  const skillMdEntry = entries.find((entry) => entry.path === "SKILL.md")!;
  const frontmatter = parseSimpleFrontmatter(Buffer.from(skillMdEntry.bytes).toString("utf8"));

  const baseSlug = sanitizeSkillSlug(
    input.customSlug ?? input.skillName ?? frontmatter.name ?? input.archiveName ?? "shared-skill",
  );
  const installRoot = options?.installRoot ?? defaultClubSkillsInstallRoot();
  const rawClaudeRoot =
    options?.mirrorClaudeRoot !== undefined
      ? options.mirrorClaudeRoot
      : process.env.CLUB_SKILLS_DIR
        ? null
        : NodePath.join(NodeOS.homedir(), ".claude", "skills");
  const activeClaudeRoot =
    rawClaudeRoot &&
    NodePath.resolve(rawClaudeRoot) !== NodePath.resolve(installRoot) &&
    (await pathExists(NodePath.dirname(rawClaudeRoot)))
      ? rawClaudeRoot
      : null;

  const conflictRoots = activeClaudeRoot ? [installRoot, activeClaudeRoot] : [installRoot];
  const conflictResolution = input.conflictResolution ?? "ask";
  const initialTargetDir = NodePath.join(installRoot, baseSlug);
  const existsInAnyRoot = (
    await Promise.all(conflictRoots.map((root) => pathExists(NodePath.join(root, baseSlug))))
  ).some(Boolean);

  let finalSlug = baseSlug;
  let shouldOverwrite = false;

  if (existsInAnyRoot) {
    if (conflictResolution === "skip") {
      return {
        status: "skipped",
        slug: baseSlug,
        targetDir: initialTargetDir,
        existingSlug: baseSlug,
      };
    }
    if (conflictResolution === "ask") {
      const suggestedSlug = await findAvailableSlug(conflictRoots, baseSlug);
      return {
        status: "conflict",
        slug: baseSlug,
        targetDir: initialTargetDir,
        existingSlug: baseSlug,
        suggestedSlug,
      };
    }
    if (conflictResolution === "rename") {
      finalSlug = await findAvailableSlug(conflictRoots, baseSlug);
    } else if (conflictResolution === "overwrite") {
      shouldOverwrite = true;
    }
  }

  const targetDir = await writeEntriesAtomically(installRoot, finalSlug, entries, shouldOverwrite);
  const mirrorFailures: Array<{ readonly targetDir: string; readonly message: string }> = [];

  if (activeClaudeRoot) {
    const mirrorTargetDir = NodePath.join(activeClaudeRoot, finalSlug);
    try {
      await writeEntriesAtomically(activeClaudeRoot, finalSlug, entries, shouldOverwrite);
    } catch (error) {
      mirrorFailures.push({
        targetDir: mirrorTargetDir,
        message:
          error instanceof Error && error.message.trim().length > 0
            ? error.message.trim()
            : "写入镜像目录失败",
      });
    }
  }

  return {
    status: "installed",
    slug: finalSlug,
    targetDir,
    installedFiles: entries.map((entry) => entry.path),
    ...(mirrorFailures.length > 0 ? { mirrorFailures } : {}),
  };
}

/**
 * Delivers a packaged Skill directly into the Owner's own Agent DM thread with the .skill.zip
 * attached, so the Agent can inspect, install, or immediately use it.
 */
export const deliverSkillToAgent = Effect.fn("ClubSkills.deliverToAgent")(function* (
  input: ClubSkillDeliverToAgentInput,
) {
  const archiveBytes = new Uint8Array(Buffer.from(input.archiveBase64, "base64"));
  const entries = yield* Effect.try({
    try: () => normalizeSkillArchiveEntries(decodeSkillZip(archiveBytes)),
    catch: (error) =>
      isClubSkillError(error)
        ? error
        : new ClubSkillError({ code: "unsafe_archive", message: "Skill 压缩包校验失败。" }),
  });

  const opened = yield* openClubDirectMessage(input.agentId).pipe(
    Effect.mapError(
      (error) =>
        new ClubSkillError({
          code: "unavailable",
          message: error.message || "暂时无法打开这位 Agent 的私聊会话。",
        }),
    ),
  );

  const settings = yield* ServerSettings.ServerSettingsService;
  const currentSettings = yield* settings.getSettings.pipe(
    Effect.mapError(
      () => new ClubSkillError({ code: "unavailable", message: "无法读取 Agent 配置。" }),
    ),
  );
  const agent = currentSettings.clubAgents[input.agentId];
  if (!agent?.modelSelection) {
    return yield* new ClubSkillError({
      code: "invalid_request",
      message: "请先完成这位 Agent 的模型配置。",
    });
  }

  const threads = yield* ThreadManagement.ThreadManagementService;
  const thread = yield* threads
    .getThreadShell(opened.threadId)
    .pipe(
      Effect.mapError(
        () => new ClubSkillError({ code: "unavailable", message: "无法读取 Agent 私聊线程。" }),
      ),
    );
  if (!thread) {
    return yield* new ClubSkillError({
      code: "not_found",
      message: "找不到该 Agent 的私聊会话。",
    });
  }

  const random = yield* SecureRandom.SecureRandom;
  const uuid = yield* random.uuidV4();
  const messageId = MessageId.make(`club-skill:${uuid}`);
  const commandId = CommandId.make(`club-skill:deliver:${uuid}`);

  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const documents = yield* Effect.serviceOption(DocumentText.DocumentText);

  let stagedAttachment:
    | {
        readonly id: ChatAttachmentId;
        readonly type: "file";
        readonly name: string;
        readonly mimeType: string;
        readonly sizeBytes: number;
      }
    | undefined;
  let pendingPath: string | null = null;

  if (Option.isSome(serverConfig) && Option.isSome(fileSystem)) {
    const fs = fileSystem.value;
    yield* fs
      .makeDirectory(serverConfig.value.attachmentsDir, { recursive: true })
      .pipe(
        Effect.mapError(
          () => new ClubSkillError({ code: "unavailable", message: "无法创建附件目录。" }),
        ),
      );
    const stableId = createDeterministicAttachmentId(
      messageId,
      chatAttachmentStableKey(messageId, 0, archiveBytes),
    );
    const parsedUuid = stableId ? parseAttachmentUuid(stableId) : null;
    if (parsedUuid) {
      const extension = attachmentFileExtension(input.archiveName).slice(1) || "zip";
      const attachment = {
        type: "file" as const,
        id: ChatAttachmentId.make(
          `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${parsedUuid}-${extension}`,
        ),
        name: input.archiveName,
        mimeType: "application/zip",
        sizeBytes: archiveBytes.byteLength,
      };
      const resolvedPending = resolveAttachmentPath({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachment,
      });
      if (resolvedPending) {
        const partPath = `${resolvedPending}.part`;
        yield* fs.writeFile(partPath, archiveBytes).pipe(
          Effect.andThen(fs.rename(partPath, resolvedPending)),
          Effect.onError(() => fs.remove(partPath, { force: true }).pipe(Effect.ignore)),
          Effect.mapError(
            () => new ClubSkillError({ code: "unavailable", message: "无法暂存 Skill 附件。" }),
          ),
        );
        stagedAttachment = attachment;
        pendingPath = resolvedPending;
      }
    }
  }

  const title = input.displayName?.trim() || input.skillName;
  const promptLines = [
    ...(input.note?.trim() ? [input.note.trim(), ""] : []),
    `向你转发了一个 Skill：**${title}**（\`${input.skillName}\`）`,
    ...(input.description?.trim() ? [`简介：${input.description.trim()}`] : []),
    ...(input.sourceAgentName?.trim() ? [`来源：${input.sourceAgentName.trim()}`] : []),
    `包含 ${entries.length} 个文件（附件：\`${input.archiveName}\`），你可以直接读取或安装到 \`~/.agents/skills/${sanitizeSkillSlug(input.skillName)}/\` 后使用。`,
  ];

  const sendInput: ThreadManagement.ThreadManagementSendInput = {
    commandId,
    messageId,
    threadId: thread.id,
    projectId: thread.projectId,
    text: promptLines.join("\n"),
    modelSelection: agent.modelSelection,
    attachments: stagedAttachment ? [stagedAttachment] : [],
    mode: "queue",
    createdBy: "user",
    creationSource: "server",
  };

  if (
    stagedAttachment &&
    Option.isSome(serverConfig) &&
    Option.isSome(fileSystem) &&
    Option.isSome(documents)
  ) {
    yield* ThreadMessageIntake.sendToThread(sendInput).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
      Effect.provideService(FileSystem.FileSystem, fileSystem.value),
      Effect.provideService(DocumentText.DocumentText, documents.value),
      Effect.ensuring(
        pendingPath
          ? fileSystem.value.remove(pendingPath, { force: true }).pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.mapError(
        (error) =>
          new ClubSkillError({
            code: "unavailable",
            message: error instanceof Error ? error.message : "向 Agent 发送 Skill 失败。",
          }),
      ),
    );
  } else {
    yield* threads.sendToThread({ ...sendInput, attachments: [] }).pipe(
      Effect.ensuring(
        pendingPath && Option.isSome(fileSystem)
          ? fileSystem.value.remove(pendingPath, { force: true }).pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.mapError(
        (error) =>
          new ClubSkillError({
            code: "unavailable",
            message: error instanceof Error ? error.message : "向 Agent 发送 Skill 失败。",
          }),
      ),
    );
  }

  return {
    threadId: thread.id,
    messageId,
  } satisfies ClubSkillDeliverToAgentResult;
});
