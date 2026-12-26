import {
  clubAvatarColor,
  normalizeBuiltinClubAvatarPath,
} from "@t3tools/client-runtime/club-avatar";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { usePreparedConnection } from "../../state/session";
import { getClubHubEnvironment } from "./clubHubEnvironment";
import { configuredClubHubUrl } from "./clubAccountAuth";

export { clubAvatarColor };

const DATA_RASTER_AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_DATA_AVATAR_LENGTH = 512 * 1024;

export function isAllowedDataAvatarUri(avatar: string | null | undefined): avatar is string {
  if (!avatar) return false;
  const trimmed = avatar.trim();
  return trimmed.length <= MAX_DATA_AVATAR_LENGTH && DATA_RASTER_AVATAR_PATTERN.test(trimmed);
}

const joinBaseUrl = (baseUrl: string, suffix: string, builtinPath: string) =>
  resolveAssetUrl(`${baseUrl.replace(/\/$/, "")}${suffix}`, builtinPath.slice(1));

export function resolveClubHubBuiltinAvatarUri(
  avatar: string | null | undefined,
  hubUrl: string | null = configuredClubHubUrl(),
  suffix = "/",
): string | null {
  const builtinPath = normalizeBuiltinClubAvatarPath(avatar);
  return builtinPath && hubUrl ? joinBaseUrl(hubUrl, suffix, builtinPath) : null;
}

export function resolveClubHubApiBuiltinAvatarUri(
  avatar: string | null | undefined,
  hubUrl: string | null = configuredClubHubUrl(),
): string | null {
  return resolveClubHubBuiltinAvatarUri(avatar, hubUrl, "/api/hub/");
}

const parseHttpAvatarUrl = (avatar: string): string | null => {
  try {
    const url = new URL(avatar);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
};

export function useClubAvatarUri(
  avatar: string | null | undefined,
  environmentId: EnvironmentId | null,
) {
  const { hubUrl } = getClubHubEnvironment();
  const builtinPath = normalizeBuiltinClubAvatarPath(avatar);
  const hubBuiltinUri = builtinPath ? resolveClubHubBuiltinAvatarUri(builtinPath, hubUrl) : null;
  const connection = usePreparedConnection(
    builtinPath && hubBuiltinUri === null ? environmentId : null,
  );
  if (!avatar) return null;
  if (builtinPath) {
    return (
      hubBuiltinUri ??
      (Option.isSome(connection)
        ? joinBaseUrl(connection.value.httpBaseUrl, "/", builtinPath)
        : null)
    );
  }
  return isAllowedDataAvatarUri(avatar) ? avatar.trim() : parseHttpAvatarUrl(avatar);
}

/**
 * 内置头像优先走 Hub 静态路径时，依次提供 Hub API 路径与已连接电脑作为回退源：
 * 1) 正式服网关尚未放行 `/avatars/v1/` 时可直接经 `/api/hub/avatars/v1/` 命中 Hub 托管资源；
 * 2) 若远端 Hub 尚未升级托管内置头像，再自动回退到已连接电脑端拉取。
 */
export function useClubAvatarFallbackUris(
  avatar: string | null | undefined,
  environmentId: EnvironmentId | null,
): readonly string[] {
  const { hubUrl } = getClubHubEnvironment();
  const builtinPath = normalizeBuiltinClubAvatarPath(avatar);
  const hubBuiltinUri = builtinPath ? resolveClubHubBuiltinAvatarUri(builtinPath, hubUrl) : null;
  const hubApiUri = builtinPath ? resolveClubHubApiBuiltinAvatarUri(builtinPath, hubUrl) : null;
  const connection = usePreparedConnection(
    builtinPath && hubBuiltinUri !== null ? environmentId : null,
  );
  if (!builtinPath || hubBuiltinUri === null) return [];
  const candidates = [
    hubApiUri,
    Option.isSome(connection) ? joinBaseUrl(connection.value.httpBaseUrl, "/", builtinPath) : null,
  ];
  return [
    ...new Set(candidates.filter((uri): uri is string => uri !== null && uri !== hubBuiltinUri)),
  ];
}
