import * as NodeOS from "node:os";

import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";

const VIEWED_IMAGE_CACHE_DIR_NAME = "viewed-images";
const MAX_CACHED_VIEWED_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CACHED_VIEWED_IMAGES_PER_THREAD = 64;

let tempFileSequence = 0;

function normalizePathForCompare(path: Path.Path, filePath: string): string {
  const resolved = path.resolve(filePath);
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
}

function isWithinDirectory(path: Path.Path, candidate: string, directory: string): boolean {
  const normalizedCandidate = normalizePathForCompare(path, candidate);
  const normalizedDirectory = normalizePathForCompare(path, directory);
  const prefix = normalizedDirectory.endsWith(path.sep)
    ? normalizedDirectory
    : `${normalizedDirectory}${path.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

function ephemeralTempRoots(path: Path.Path): ReadonlyArray<string> {
  const roots = new Set<string>([NodeOS.tmpdir()]);
  if (path.sep !== "\\") {
    roots.add("/tmp");
    roots.add("/private/tmp");
    roots.add("/var/folders");
    roots.add("/private/var/folders");
  }
  return [...roots];
}

/**
 * 判断路径是否属于运行过程中容易被清理的临时目录图片（如 `/tmp/chrome_*.png`、`os.tmpdir()`）。
 * 仅对这类易失临时截图做服务端快照兜底，工作区常驻图片仍直接读取源文件。
 */
export function isEphemeralTempImagePath(path: Path.Path, filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return false;
  if (!isWorkspaceImagePreviewPath(trimmed)) return false;
  return ephemeralTempRoots(path).some((root) => isWithinDirectory(path, trimmed, root));
}

export function canonicalizeViewedImageKeyPath(path: Path.Path, filePath: string): string {
  const resolved = path.resolve(filePath);
  if (resolved.startsWith("/private/tmp/") || resolved.startsWith("/private/var/folders/")) {
    return resolved.slice("/private".length);
  }
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
}

function deterministicHexHash(value: string): string {
  let h1 = 0xdeadbeef ^ value.length;
  let h2 = 0x41c6ce57 ^ value.length;
  let h3 = 0x9e3779b9 ^ value.length;
  let h4 = 0x85ebca6b ^ value.length;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ ch, 2246822519);
    h4 = Math.imul(h4 ^ ch, 3266489917);
  }
  const mix = (a: number, b: number) =>
    Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  return [mix(h1, h2), mix(h2, h3), mix(h3, h4), mix(h4, h1)]
    .map((part) => (part >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function viewedImageCacheFilePath(input: {
  readonly path: Path.Path;
  readonly stateDir: string;
  readonly threadId: string;
  readonly sourcePath: string;
}): string {
  const ext = input.path.extname(input.sourcePath).toLowerCase() || ".img";
  const threadSegment = deterministicHexHash(input.threadId);
  const fileSegment = deterministicHexHash(
    canonicalizeViewedImageKeyPath(input.path, input.sourcePath),
  );
  return input.path.join(
    input.stateDir,
    VIEWED_IMAGE_CACHE_DIR_NAME,
    threadSegment,
    `${fileSegment}${ext}`,
  );
}

function isTemporaryCacheEntry(name: string): boolean {
  return name.startsWith(".") || name.endsWith(".tmp");
}

export function isWithinViewedImageCacheDir(
  path: Path.Path,
  stateDir: string,
  filePath: string,
): boolean {
  return isWithinDirectory(path, filePath, path.join(stateDir, VIEWED_IMAGE_CACHE_DIR_NAME));
}

const evictOldestCacheEntries = Effect.fn("ViewedImageCache.evictOldestCacheEntries")(function* (
  dir: string,
  entries: ReadonlyArray<string>,
  countToEvict: number,
) {
  if (countToEvict <= 0) return;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const entryStats = yield* Effect.forEach(
    entries,
    (name) => {
      const fullPath = path.join(dir, name);
      return fs.stat(fullPath).pipe(
        Effect.map((info) => ({
          fullPath,
          mtimeMs: Option.getOrNull(info.mtime)?.getTime() ?? 0,
        })),
        Effect.orElseSucceed(() => ({ fullPath, mtimeMs: 0 })),
      );
    },
    { concurrency: 8 },
  );
  entryStats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const victim of entryStats.slice(0, countToEvict)) {
    yield* fs.remove(victim.fullPath).pipe(Effect.orElseSucceed(() => undefined));
  }
});

export const snapshotEphemeralViewedImage = Effect.fn(
  "ViewedImageCache.snapshotEphemeralViewedImage",
)(function* (input: {
  readonly stateDir: string;
  readonly threadId: string;
  readonly sourcePath: string;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!isEphemeralTempImagePath(path, input.sourcePath)) return false;

  const targetPath = viewedImageCacheFilePath({
    path,
    stateDir: input.stateDir,
    threadId: input.threadId,
    sourcePath: input.sourcePath,
  });

  return yield* Effect.gen(function* () {
    // 先解析真实路径并复验，阻止 /tmp 符号链接逃逸到受保护文件或 stateDir 内部。
    const canonicalSourcePath = yield* fs.realPath(input.sourcePath);
    if (!isEphemeralTempImagePath(path, canonicalSourcePath)) {
      return false;
    }
    const canonicalStateDir = yield* fs
      .realPath(input.stateDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.stateDir)));
    if (isWithinDirectory(path, canonicalSourcePath, canonicalStateDir)) {
      return false;
    }
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isSome(serverConfigOpt)) {
      const isServerInternal = yield* makeIsServerInternalPath.pipe(
        Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
      );
      if (yield* isServerInternal(canonicalSourcePath)) {
        return false;
      }
    }

    const stat = yield* fs.stat(canonicalSourcePath);
    const size = Number(stat.size);
    if (stat.type !== "File" || size <= 0 || size > MAX_CACHED_VIEWED_IMAGE_BYTES) {
      return false;
    }

    const dir = path.dirname(targetPath);
    yield* fs.makeDirectory(dir, { recursive: true });
    const existing = yield* fs.stat(targetPath).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none()),
    );
    const alreadyCached = Option.isSome(existing) && existing.value.type === "File";
    if (alreadyCached) {
      const sourceMtime = Option.getOrNull(stat.mtime)?.getTime() ?? 0;
      const existingMtime = Option.getOrNull(existing.value.mtime)?.getTime() ?? 0;
      if (Number(existing.value.size) === size && existingMtime >= sourceMtime) {
        return true;
      }
    } else {
      const rawEntries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      const cachedEntries = rawEntries.filter((name) => !isTemporaryCacheEntry(name));
      if (cachedEntries.length >= MAX_CACHED_VIEWED_IMAGES_PER_THREAD) {
        yield* evictOldestCacheEntries(
          dir,
          cachedEntries,
          cachedEntries.length - MAX_CACHED_VIEWED_IMAGES_PER_THREAD + 1,
        );
      }
    }

    const now = yield* Clock.currentTimeMillis;
    tempFileSequence += 1;
    const tempTarget = path.join(
      dir,
      `.${path.basename(targetPath)}-${now.toString(36)}-${tempFileSequence.toString(36)}.tmp`,
    );
    yield* fs
      .copyFile(canonicalSourcePath, tempTarget)
      .pipe(
        Effect.andThen(fs.rename(tempTarget, targetPath)),
        Effect.ensuring(fs.remove(tempTarget).pipe(Effect.orElseSucceed(() => undefined))),
      );
    return true;
  }).pipe(Effect.orElseSucceed(() => false));
});

export const resolveCachedViewedImagePath = Effect.fn(
  "ViewedImageCache.resolveCachedViewedImagePath",
)(function* (input: {
  readonly stateDir: string;
  readonly threadId: string;
  readonly sourcePath: string;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!isEphemeralTempImagePath(path, input.sourcePath)) return null;
  const targetPath = viewedImageCacheFilePath({
    path,
    stateDir: input.stateDir,
    threadId: input.threadId,
    sourcePath: input.sourcePath,
  });
  const stat = yield* fs.stat(targetPath).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none()),
  );
  return Option.isSome(stat) && stat.value.type === "File" && Number(stat.value.size) > 0
    ? targetPath
    : null;
});
