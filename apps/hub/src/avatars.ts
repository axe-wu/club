// @effect-diagnostics nodeBuiltinImport:off -- Hub 托管内置 SVG/PNG 静态头像文件。
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { compressBufferAsync, type HttpEncoding } from "./compression.ts";

const BUILTIN_AVATAR_PATH_PATTERN =
  /^(?:\/api\/hub)?\/avatars\/v1\/((?:[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*\.(?:svg|png))$/i;

export function matchBuiltinAvatarPathname(pathname: string): string | null {
  if (pathname.includes("..") || pathname.includes("\0")) return null;
  const match = BUILTIN_AVATAR_PATH_PATTERN.exec(pathname);
  return match?.[1] ?? null;
}

export function builtinAvatarPngPath(avatarUrl: string | null | undefined): string | null {
  const trimmed = avatarUrl?.trim();
  if (!trimmed) return null;
  const matched = matchBuiltinAvatarPathname(trimmed);
  if (matched === null) return null;
  return `/avatars/v1/${matched.replace(/\.svg$/i, ".png")}`;
}

/**
 * 将头像地址转换为原生通知可用的位图（PNG/JPEG/WebP）地址：
 * - 内置 `/avatars/v1/.../*.svg` 转为同名 `.png`，配置了 Hub 公网 API 根地址时拼出完整 HTTPS URL；
 * - 外部 `http(s)` 位图地址（如 OSS/Club 头像）原样透传；外部 `.svg` 无法被 iOS/Windows 通知直接渲染，返回 undefined。
 */
export function resolvePushAvatarUrl(
  avatarUrl: string | null | undefined,
  publicApiBaseUrl?: string,
): string | undefined {
  const trimmed = avatarUrl?.trim();
  if (!trimmed) return undefined;
  const builtinPng = builtinAvatarPngPath(trimmed);
  if (builtinPng !== null) {
    const base = publicApiBaseUrl?.trim().replace(/\/+$/, "");
    return base ? `${base}${builtinPng}` : builtinPng;
  }
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    /\.svg$/i.test(parsed.pathname)
  ) {
    return undefined;
  }
  return parsed.href;
}

export function resolveBuiltinAvatarsRoot(explicitDir?: string): string | null {
  const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const candidates = [
    explicitDir?.trim(),
    process.env.HUB_AVATARS_DIR?.trim(),
    NodePath.resolve(moduleDir, "avatars/v1"),
    NodePath.resolve(moduleDir, "../dist/avatars/v1"),
    NodePath.resolve(moduleDir, "../../web/public/avatars/v1"),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (NodeFS.statSync(candidate).isDirectory()) {
        return NodePath.resolve(candidate);
      }
    } catch {
      // 目录不存在时继续检查下一候选路径。
    }
  }
  return null;
}

export interface BuiltinAvatarAsset {
  readonly bytes: Buffer;
  readonly contentType: "image/svg+xml; charset=utf-8" | "image/png";
  readonly isSvg: boolean;
  readonly etag: string;
  readonly encoding: HttpEncoding;
  readonly skippedDueToBackpressure?: boolean;
}

const MAX_AVATAR_CACHE_BYTES = 16 * 1024 * 1024;
type CachedAvatarEntry = {
  readonly mtimeMs: number;
  readonly size: number;
  bytes: number;
  readonly asset: Promise<BuiltinAvatarAsset | null>;
};
const avatarCache = new Map<string, CachedAvatarEntry>();
let avatarCachedBytes = 0;

function evictAvatarCache(key: string): void {
  const entry = avatarCache.get(key);
  if (!entry) return;
  avatarCachedBytes -= entry.bytes;
  avatarCache.delete(key);
}

export function clearBuiltinAvatarCacheForTest(): void {
  avatarCache.clear();
  avatarCachedBytes = 0;
}

function makeAvatarEtag(size: number, mtimeMs: number, encoding: HttpEncoding): string {
  const suffix = encoding ? `-${encoding}` : "";
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}${suffix}"`;
}

export async function readBuiltinAvatarAsset(
  avatarsRoot: string,
  relativePath: string,
  acceptEncoding: HttpEncoding = null,
  options?: { readonly force?: boolean },
): Promise<BuiltinAvatarAsset | null> {
  const root = NodePath.resolve(avatarsRoot);
  const filePath = NodePath.resolve(root, relativePath);
  const prefix = root.endsWith(NodePath.sep) ? root : `${root}${NodePath.sep}`;
  if (!filePath.startsWith(prefix)) return null;
  let info: NodeFS.Stats;
  try {
    info = await NodeFSP.stat(filePath);
    if (!info.isFile()) return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw error;
  }
  const isSvg = /\.svg$/i.test(relativePath);
  const variant: HttpEncoding = isSvg ? acceptEncoding : null;
  const force = isSvg && options?.force === true && variant !== null;
  const key = `${variant ?? "identity"}${force ? ":force" : ""}:${filePath}`;
  const cached = avatarCache.get(key);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    avatarCache.delete(key);
    avatarCache.set(key, cached);
    return cached.asset;
  }
  if (cached) evictAvatarCache(key);

  const asset = NodeFSP.readFile(filePath).then(
    async (raw): Promise<BuiltinAvatarAsset | null> => {
      const compressed = isSvg
        ? await compressBufferAsync(raw, variant, {
            minBytes: 512,
            brotliQuality: 6,
            gzipLevel: 6,
            force,
          })
        : { data: raw, encoding: null as HttpEncoding };
      if (compressed.skippedDueToBackpressure) {
        return {
          bytes: compressed.data,
          contentType: isSvg ? "image/svg+xml; charset=utf-8" : "image/png",
          isSvg,
          etag: makeAvatarEtag(info.size, info.mtimeMs, compressed.encoding),
          encoding: compressed.encoding,
          skippedDueToBackpressure: true,
        };
      }
      return {
        bytes: compressed.data,
        contentType: isSvg ? "image/svg+xml; charset=utf-8" : "image/png",
        isSvg,
        etag: makeAvatarEtag(info.size, info.mtimeMs, compressed.encoding),
        encoding: compressed.encoding,
      };
    },
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
      throw error;
    },
  );
  const entry: CachedAvatarEntry = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    bytes: 0,
    asset,
  };
  avatarCache.set(key, entry);
  try {
    const resolved = await asset;
    if (avatarCache.get(key) !== entry) return resolved;
    if (!resolved) {
      evictAvatarCache(key);
      return null;
    }
    if (resolved.skippedDueToBackpressure) {
      evictAvatarCache(key);
      return resolved;
    }
    entry.bytes = resolved.bytes.buffer.byteLength;
    avatarCachedBytes += entry.bytes;
    if (entry.bytes === 0 || entry.bytes > MAX_AVATAR_CACHE_BYTES) evictAvatarCache(key);
    while (avatarCachedBytes > MAX_AVATAR_CACHE_BYTES) {
      const oldest = avatarCache.keys().next().value;
      if (oldest === undefined) break;
      evictAvatarCache(oldest);
    }
    return resolved;
  } catch (error) {
    if (avatarCache.get(key) === entry) evictAvatarCache(key);
    throw error;
  }
}
