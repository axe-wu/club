import {
  clubAvatarInitial,
  normalizeBuiltinClubAvatarPath,
} from "@t3tools/client-runtime/club-avatar";
import type { EnvironmentId } from "@t3tools/contracts";
import { Image } from "expo-image";
import { memo, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { AppText } from "../../components/ui/AppText";
import { SvgErrorBoundary } from "../../lib/safeSvg";
import { clubAvatarColor, useClubAvatarFallbackUris, useClubAvatarUri } from "./clubAvatar";
import {
  MAX_CLUB_AVATAR_RAW_CHARS,
  resolveClubAvatarSvg,
  type ResolvedClubAvatarAsset,
} from "./clubAvatarSvg";
import { useClubMobileIsDark, useClubMobilePalette } from "./clubTheme";

const MAX_SVG_CACHE_ENTRIES = 128;
const DISK_CACHE_DIR_NAME = "club-avatars-v1";
const resolvedSvgCache = new Map<string, ResolvedClubAvatarAsset>();
const inFlightSvgRequests = new Map<string, Promise<ResolvedClubAvatarAsset>>();
const inFlightAvatarLoads = new Map<
  string,
  Promise<{ readonly resolvedUri: string; readonly asset: ResolvedClubAvatarAsset }>
>();

function getCachedSvgAsset(uri: string): ResolvedClubAvatarAsset | undefined {
  const cached = resolvedSvgCache.get(uri);
  if (!cached) return undefined;
  // 命中后刷新 LRU 顺序。
  resolvedSvgCache.delete(uri);
  resolvedSvgCache.set(uri, cached);
  return cached;
}

function setCachedSvgAsset(uri: string, asset: ResolvedClubAvatarAsset): void {
  if (resolvedSvgCache.has(uri)) {
    resolvedSvgCache.delete(uri);
  } else if (resolvedSvgCache.size >= MAX_SVG_CACHE_ENTRIES) {
    const oldestKey = resolvedSvgCache.keys().next().value;
    if (oldestKey !== undefined) resolvedSvgCache.delete(oldestKey);
  }
  resolvedSvgCache.set(uri, asset);
}

const BUILTIN_CLUB_SVG_REL_PATTERN = /^(?:[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*\.svg$/i;

function normalizedBuiltinSvgPath(avatarUrl?: string | null): string | null {
  const rawPath = avatarUrl?.trim().split(/[?#]/, 1)[0] ?? "";
  const normalized =
    !rawPath || rawPath.includes("..") ? null : normalizeBuiltinClubAvatarPath(rawPath);
  return normalized && BUILTIN_CLUB_SVG_REL_PATTERN.test(normalized.slice("/avatars/v1/".length))
    ? normalized
    : null;
}

/** 仅对受信任的内置 Club 头像包走自定义 SVG 内联；外部 HTTP(S) 与安全位图 data URI 直连 `expo-image`。 */
export const isBuiltinClubSvgAvatar = (avatarUrl?: string | null): boolean =>
  normalizedBuiltinSvgPath(avatarUrl) !== null;

const diskCacheKeyForBuiltinAvatar = (avatarUrl?: string | null): string | null =>
  normalizedBuiltinSvgPath(avatarUrl)
    ?.slice("/avatars/v1/".length)
    .toLowerCase()
    .replaceAll("/", "__") ?? null;

async function openBuiltinAvatarCacheFile(cacheKey: string, ensureDirectory: boolean) {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.cache, DISK_CACHE_DIR_NAME);
  if (ensureDirectory) {
    directory.create({ idempotent: true, intermediates: true });
  }
  return new File(directory, cacheKey);
}

async function readBuiltinSvgFromDisk(cacheKey: string): Promise<ResolvedClubAvatarAsset | null> {
  try {
    const file = await openBuiltinAvatarCacheFile(cacheKey, false);
    if (!file.exists) return null;
    const rawXml = await file.text();
    try {
      return resolveClubAvatarSvg(rawXml);
    } catch {
      try {
        file.delete();
      } catch {
        // 清理损坏缓存失败不阻断网络回拉。
      }
      return null;
    }
  } catch {
    return null;
  }
}

async function writeBuiltinSvgToDisk(cacheKey: string, rawXml: string): Promise<void> {
  try {
    const file = await openBuiltinAvatarCacheFile(cacheKey, true);
    file.write(rawXml);
  } catch {
    // 硬盘缓存写入失败不影响内存态渲染。
  }
}

async function deleteBuiltinSvgFromDisk(cacheKey: string): Promise<void> {
  try {
    const file = await openBuiltinAvatarCacheFile(cacheKey, false);
    if (file.exists) file.delete();
  } catch {
    // 忽略删除异常。
  }
}

export function resetClubAvatarSvgCacheForTest(): void {
  resolvedSvgCache.clear();
  inFlightSvgRequests.clear();
  inFlightAvatarLoads.clear();
}

function fetchBuiltinSvgAvatarAsset(
  uri: string,
  diskCacheKey: string | null,
): Promise<ResolvedClubAvatarAsset> {
  const cached = getCachedSvgAsset(uri);
  if (cached) return Promise.resolve(cached);
  const existing = inFlightSvgRequests.get(uri);
  if (existing) return existing;

  const request = fetch(uri)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Avatar fetch failed (${response.status})`);
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/html")) {
        throw new Error("Avatar response returned HTML fallback");
      }
      const declaredLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_CLUB_AVATAR_RAW_CHARS) {
        throw new Error("Avatar response exceeds size limit");
      }
      const xml = await response.text();
      const resolved = resolveClubAvatarSvg(xml);
      setCachedSvgAsset(uri, resolved);
      if (diskCacheKey) {
        void writeBuiltinSvgToDisk(diskCacheKey, xml);
      }
      return resolved;
    })
    .finally(() => {
      inFlightSvgRequests.delete(uri);
    });

  inFlightSvgRequests.set(uri, request);
  return request;
}

function loadBuiltinSvgAvatarWithFallback(
  candidateUris: readonly string[],
  diskCacheKey: string | null,
): Promise<{ readonly resolvedUri: string; readonly asset: ResolvedClubAvatarAsset }> {
  const loadKey = `${diskCacheKey ?? ""}\0${candidateUris.join("\0")}`;
  const existing = inFlightAvatarLoads.get(loadKey);
  if (existing) return existing;

  const load = (async () => {
    const primaryUri = candidateUris[0]!;
    if (diskCacheKey) {
      const diskAsset = await readBuiltinSvgFromDisk(diskCacheKey);
      if (diskAsset) {
        setCachedSvgAsset(primaryUri, diskAsset);
        return { resolvedUri: primaryUri, asset: diskAsset };
      }
    }
    let lastError: unknown;
    for (const uri of candidateUris) {
      try {
        const asset = await fetchBuiltinSvgAvatarAsset(uri, diskCacheKey);
        if (uri !== primaryUri) {
          setCachedSvgAsset(primaryUri, asset);
        }
        return { resolvedUri: uri, asset };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("Avatar fetch failed");
  })().finally(() => {
    inFlightAvatarLoads.delete(loadKey);
  });

  inFlightAvatarLoads.set(loadKey, load);
  return load;
}

export interface ClubAvatarProps {
  readonly environmentId: EnvironmentId | null;
  readonly avatarUrl?: string | null;
  readonly avatarId: string;
  readonly name: string;
  readonly size: number;
  readonly fontSize?: number;
  /** 默认圆形；群头像拼图内的格子传 0 得到方形。 */
  readonly borderRadius?: number;
  readonly testID?: string;
}

export const ClubAvatar = memo(function ClubAvatar({
  environmentId,
  avatarUrl,
  avatarId,
  name,
  size,
  fontSize,
  borderRadius,
  testID,
}: ClubAvatarProps) {
  const palette = useClubMobilePalette();
  const isDark = useClubMobileIsDark();
  const avatarUri = useClubAvatarUri(avatarUrl, environmentId);
  const fallbackAvatarUris = useClubAvatarFallbackUris(avatarUrl, environmentId);
  const wantsBuiltinSvg = avatarUri !== null && isBuiltinClubSvgAvatar(avatarUrl);
  const diskCacheKey = wantsBuiltinSvg ? diskCacheKeyForBuiltinAvatar(avatarUrl) : null;
  const candidateUris = wantsBuiltinSvg && avatarUri ? [avatarUri, ...fallbackAvatarUris] : [];
  const requestKey = wantsBuiltinSvg && avatarUri ? candidateUris.join("\0") : null;
  let cachedSvgEntry: { readonly uri: string; readonly asset: ResolvedClubAvatarAsset } | null =
    null;
  if (wantsBuiltinSvg) {
    for (const uri of candidateUris) {
      const asset = resolvedSvgCache.get(uri);
      if (asset) {
        cachedSvgEntry = { uri, asset };
        break;
      }
    }
  }

  const [svgState, setSvgState] = useState<{
    readonly key: string;
    readonly resolvedUri: string | null;
    readonly asset: ResolvedClubAvatarAsset | null;
    readonly failed: boolean;
  } | null>(null);
  const [rasterFailedUri, setRasterFailedUri] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads builtin Club SVG avatar from disk cache, Hub, or connected computer fallback
  useEffect(() => {
    if (!wantsBuiltinSvg || !avatarUri || !requestKey) {
      return;
    }
    const uris = requestKey.split("\0");
    if (uris.some((uri) => getCachedSvgAsset(uri) !== undefined)) {
      return;
    }

    let cancelled = false;
    void loadBuiltinSvgAvatarWithFallback(uris, diskCacheKey).then(
      ({ resolvedUri, asset }) => {
        if (!cancelled) {
          setSvgState({ key: requestKey, resolvedUri, asset, failed: false });
        }
      },
      () => {
        if (!cancelled) {
          setSvgState({ key: requestKey, resolvedUri: null, asset: null, failed: true });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [wantsBuiltinSvg, avatarUri, requestKey, diskCacheKey]);

  const activeSvg =
    wantsBuiltinSvg && requestKey
      ? svgState?.key === requestKey && svgState.failed
        ? svgState
        : cachedSvgEntry !== null
          ? {
              key: requestKey,
              resolvedUri: cachedSvgEntry.uri,
              asset: cachedSvgEntry.asset,
              failed: false,
            }
          : svgState?.key === requestKey
            ? svgState
            : null
      : null;
  const rasterUri = wantsBuiltinSvg
    ? activeSvg?.asset?.kind === "raster"
      ? activeSvg.asset.uri
      : null
    : avatarUri;
  const loadFailed = wantsBuiltinSvg
    ? activeSvg?.failed === true || (rasterUri !== null && rasterFailedUri === rasterUri)
    : rasterUri !== null && rasterFailedUri === rasterUri;

  // 有头像且未失败时容器透明，不铺底色也不渲染首字。
  const showFallback = avatarUri === null || loadFailed;
  const fallbackColor = showFallback ? clubAvatarColor(avatarId, isDark) : "transparent";
  const resolvedFontSize = fontSize ?? Math.max(10, Math.round(size * 0.41));

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          width: size,
          height: size,
          borderRadius: borderRadius ?? size / 2,
          backgroundColor: fallbackColor,
        },
      ]}
    >
      {showFallback ? (
        <AppText
          allowFontScaling={false}
          style={[
            styles.initial,
            {
              color: palette.ink,
              fontSize: resolvedFontSize,
              lineHeight: Math.round(resolvedFontSize * 1.2),
            },
          ]}
        >
          {clubAvatarInitial(name, "?")}
        </AppText>
      ) : null}
      {!showFallback &&
      wantsBuiltinSvg &&
      activeSvg?.asset?.kind === "svg" &&
      activeSvg.resolvedUri &&
      requestKey
        ? (() => {
            const handleSvgError = () => {
              for (const uri of candidateUris) resolvedSvgCache.delete(uri);
              if (activeSvg.resolvedUri) resolvedSvgCache.delete(activeSvg.resolvedUri);
              if (diskCacheKey) void deleteBuiltinSvgFromDisk(diskCacheKey);
              setSvgState({ key: requestKey, resolvedUri: null, asset: null, failed: true });
            };
            return (
              <SvgErrorBoundary resetKey={activeSvg.asset.xml} onError={handleSvgError}>
                <SvgXml
                  xml={activeSvg.asset.xml}
                  width={size}
                  height={size}
                  onError={handleSvgError}
                />
              </SvgErrorBoundary>
            );
          })()
        : null}
      {!showFallback && rasterUri !== null ? (
        <Image
          source={{ uri: rasterUri }}
          recyclingKey={rasterUri}
          cachePolicy="memory-disk"
          contentFit="cover"
          accessibilityIgnoresInvertColors
          style={StyleSheet.absoluteFill}
          onError={() => setRasterFailedUri(rasterUri)}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
  },
  initial: {
    fontFamily: "System",
    fontWeight: "600",
  },
});
