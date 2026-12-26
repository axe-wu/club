// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib for deterministic ZIP encoding/decoding without extra runtime dependencies.
import * as NodeZlib from "node:zlib";

import {
  CLUB_SKILL_ARCHIVE_MAX_BYTES,
  CLUB_SKILL_MAX_FILES,
  CLUB_SKILL_SINGLE_FILE_MAX_BYTES,
  CLUB_SKILL_UNCOMPRESSED_MAX_BYTES,
  ClubSkillError,
} from "@t3tools/contracts";

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_MAX_RATIO = 100;
const ZIP_RATIO_FLOOR_BYTES = 64 * 1024;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface SkillZipEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SkillZipDecodeLimits {
  readonly maxArchiveBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
}

function computeCrc32(bytes: Uint8Array): number {
  return NodeZlib.crc32(bytes) >>> 0;
}

/** Validates a relative archive path for safety (no traversal, absolute paths, backslashes, NUL, or hidden segments). */
export function validateSafeSkillRelativePath(
  rawPath: string,
  options?: { readonly allowHidden?: boolean },
): string | null {
  if (!rawPath || rawPath.length > 512) return null;
  if (rawPath.includes("\0") || rawPath.includes("\\")) return null;
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) return null;
  const trimmed = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
    if (!options?.allowHidden && segment.startsWith(".")) return null;
    if (/[\p{Cc}]/u.test(segment)) return null;
  }
  return segments.join("/");
}

/** Builds a deterministic standard ZIP archive (UTF-8 filenames, CRC32, Store or Deflate). */
export function encodeSkillZip(entries: ReadonlyArray<SkillZipEntry>): Uint8Array {
  const sorted = [...entries].sort((left, right) => {
    if (left.path === "SKILL.md") return -1;
    if (right.path === "SKILL.md") return 1;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const safePath = validateSafeSkillRelativePath(entry.path);
    if (!safePath) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `不安全的 Skill 文件路径：${entry.path}`,
      });
    }
    const nameBytes = textEncoder.encode(safePath);
    const crc = computeCrc32(entry.bytes);
    const deflated = NodeZlib.deflateRawSync(entry.bytes, { level: 6 });
    const useDeflate = deflated.byteLength < entry.bytes.byteLength;
    const payload = useDeflate ? deflated : entry.bytes;
    const method = useDeflate ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, ZIP_LOCAL_FILE_HEADER_SIG, true);
    localView.setUint16(4, 20, true); // version needed 2.0
    localView.setUint16(6, ZIP_FLAG_UTF8, true);
    localView.setUint16(8, method, true);
    localView.setUint16(10, 0, true); // mod time
    localView.setUint16(12, 0x21, true); // mod date 1980-01-01
    localView.setUint32(14, crc, true);
    localView.setUint32(18, payload.byteLength, true);
    localView.setUint32(22, entry.bytes.byteLength, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, payload);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, ZIP_CENTRAL_DIR_HEADER_SIG, true);
    centralView.setUint16(4, (3 << 8) | 20, true); // Unix + 2.0
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, ZIP_FLAG_UTF8, true);
    centralView.setUint16(10, method, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, payload.byteLength, true);
    centralView.setUint32(24, entry.bytes.byteLength, true);
    centralView.setUint16(28, nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true); // extra len
    centralView.setUint16(32, 0, true); // comment len
    centralView.setUint16(34, 0, true); // disk number
    centralView.setUint16(36, 0, true); // internal attrs
    centralView.setUint32(38, (0o100644 << 16) >>> 0, true); // regular file 0644
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralChunks.push(centralHeader);

    offset += localHeader.byteLength + payload.byteLength;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const chunk of centralChunks) centralDirSize += chunk.byteLength;

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, ZIP_EOCD_SIG, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, sorted.length, true);
  eocdView.setUint16(10, sorted.length, true);
  eocdView.setUint32(12, centralDirSize, true);
  eocdView.setUint32(16, centralDirOffset, true);
  eocdView.setUint16(20, 0, true);

  const totalLength = centralDirOffset + centralDirSize + eocd.byteLength;
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const chunk of localChunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  for (const chunk of centralChunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  output.set(eocd, cursor);
  return output;
}

function findEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.byteLength - 22 - 65535);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIG) continue;
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen === bytes.byteLength) return pos;
  }
  return -1;
}

/**
 * Decodes and strictly validates a Skill ZIP archive:
 * rejects path traversal, hidden files, symlinks, encrypted entries, zip bombs, and CRC mismatches.
 */
export function decodeSkillZip(
  archiveBytes: Uint8Array,
  limits?: SkillZipDecodeLimits,
): ReadonlyArray<SkillZipEntry> {
  const maxArchiveBytes = limits?.maxArchiveBytes ?? CLUB_SKILL_ARCHIVE_MAX_BYTES;
  const maxEntries = limits?.maxEntries ?? CLUB_SKILL_MAX_FILES;
  const maxEntryBytes = limits?.maxEntryBytes ?? CLUB_SKILL_SINGLE_FILE_MAX_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? CLUB_SKILL_UNCOMPRESSED_MAX_BYTES;

  if (archiveBytes.byteLength === 0 || archiveBytes.byteLength > maxArchiveBytes) {
    throw new ClubSkillError({
      code: "too_large",
      message: "Skill 压缩包体积超出限制或为空。",
    });
  }

  const eocdOffset = findEocdOffset(archiveBytes);
  if (eocdOffset < 0) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "无效的 Skill 压缩包格式。",
    });
  }

  const view = new DataView(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDirDisk = view.getUint16(eocdOffset + 6, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || centralDirDisk !== 0) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "不支持分卷压缩的 Skill 包。",
    });
  }
  if (entryCount > maxEntries * 2) {
    throw new ClubSkillError({
      code: "too_large",
      message: "Skill 压缩包内文件数量超出限制。",
    });
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new ClubSkillError({
      code: "unsafe_archive",
      message: "Skill 压缩包目录结构异常。",
    });
  }

  const entries: SkillZipEntry[] = [];
  const seenPaths = new Set<string>();
  let totalUncompressed = 0;
  let cursor = centralDirOffset;
  const maxAllowedByRatio = Math.max(
    ZIP_RATIO_FLOOR_BYTES,
    archiveBytes.byteLength * ZIP_MAX_RATIO,
  );

  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包目录项截断。",
      });
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包目录签名无效。",
      });
    }
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameEnd = cursor + 46 + nameLen;
    const nextCursor = nameEnd + extraLen + commentLen;
    if (nextCursor > centralDirOffset + centralDirSize) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包条目越界。",
      });
    }

    if ((flags & 0x0001) !== 0) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "不支持加密的 Skill 压缩包。",
      });
    }

    // Reject Unix symlinks stored in zip external attributes.
    const hostOs = versionMadeBy >>> 8;
    const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (hostOs === 3 && unixMode === UNIX_SYMLINK_MODE) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包不允许包含符号链接。",
      });
    }

    let rawName: string;
    try {
      rawName = textDecoder.decode(archiveBytes.subarray(cursor + 46, nameEnd));
    } catch {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包文件名编码无效。",
      });
    }
    cursor = nextCursor;

    const isDirectory = rawName.endsWith("/");
    const normalizedPath = validateSafeSkillRelativePath(rawName);
    if (!normalizedPath) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 压缩包包含非法路径：${rawName}`,
      });
    }
    if (isDirectory) continue;

    if (entries.length >= maxEntries) {
      throw new ClubSkillError({
        code: "too_large",
        message: `Skill 文件数量超过上限（最多 ${maxEntries} 个）。`,
      });
    }
    const caseFoldedPath = normalizedPath.toLowerCase();
    if (seenPaths.has(caseFoldedPath)) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 压缩包包含重复或大小写冲突文件：${normalizedPath}`,
      });
    }
    seenPaths.add(caseFoldedPath);

    if (uncompressedSize > maxEntryBytes) {
      throw new ClubSkillError({
        code: "too_large",
        message: `Skill 单个文件过大：${normalizedPath}`,
      });
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes || totalUncompressed > maxAllowedByRatio) {
      throw new ClubSkillError({
        code: "too_large",
        message: "Skill 解压后总大小超出安全限制。",
      });
    }

    if (localHeaderOffset + 30 > archiveBytes.byteLength) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包本地文件头越界。",
      });
    }
    if (view.getUint32(localHeaderOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIG) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包本地文件头签名无效。",
      });
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archiveBytes.byteLength) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: "Skill 压缩包文件内容越界。",
      });
    }

    const compressedSlice = archiveBytes.subarray(dataStart, dataEnd);
    let content: Uint8Array;
    if (method === ZIP_METHOD_STORE) {
      content = new Uint8Array(compressedSlice);
    } else if (method === ZIP_METHOD_DEFLATE) {
      try {
        content = new Uint8Array(
          NodeZlib.inflateRawSync(compressedSlice, {
            maxOutputLength: Math.min(Math.max(1, uncompressedSize), maxEntryBytes, maxTotalBytes),
          }),
        );
      } catch {
        throw new ClubSkillError({
          code: "unsafe_archive",
          message: `Skill 压缩包解压失败：${normalizedPath}`,
        });
      }
    } else {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 压缩包使用了不支持的压缩算法（${method}）。`,
      });
    }

    if (content.byteLength !== uncompressedSize) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 文件大小与声明不符：${normalizedPath}`,
      });
    }
    if (computeCrc32(content) !== expectedCrc) {
      throw new ClubSkillError({
        code: "unsafe_archive",
        message: `Skill 文件校验失败：${normalizedPath}`,
      });
    }

    entries.push({ path: normalizedPath, bytes: content });
  }

  return entries;
}
