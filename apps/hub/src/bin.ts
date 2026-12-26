// @effect-diagnostics nodeBuiltinImport:off -- 启动入口核对主模块路径、读取主机名。
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";

import { readApnsConfig, type ApnsConfig } from "./apns.ts";
import { startHubServer } from "./server.ts";

export function resolveHubDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const direct = env.HUB_DATABASE_URL?.trim() || env.DATABASE_URL?.trim();
  if (direct) return direct;
  const user = env.POSTGRES_USER?.trim();
  const password = env.POSTGRES_PASSWORD?.trim();
  const db = env.POSTGRES_DB?.trim();
  if (user && password && db) {
    const host = env.POSTGRES_HOST?.trim() || "club-postgres";
    const port = env.POSTGRES_PORT?.trim() || "5432";
    return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`;
  }
  throw new Error("请设置 HUB_DATABASE_URL 或 POSTGRES_USER/POSTGRES_PASSWORD/POSTGRES_DB");
}

const entryArg = process.argv[1];
const isMain =
  entryArg !== undefined &&
  import.meta.url === NodeURL.pathToFileURL(NodePath.resolve(entryArg)).href;
if (isMain) {
  const databaseUrl = resolveHubDatabaseUrl(process.env);
  const peerHost = process.env.HUB_PEER_HOST?.trim();
  const peerToken = process.env.HUB_PEER_TOKEN?.trim();
  if (Boolean(peerHost) !== Boolean(peerToken)) {
    throw new Error("Hub 实例间中继需要同时设置 HUB_PEER_HOST 和 HUB_PEER_TOKEN");
  }

  let apns: ApnsConfig | undefined;
  if (process.env.APNS_TEAM_ID || process.env.APNS_KEY_ID || process.env.APNS_PRIVATE_KEY)
    try {
      apns = readApnsConfig(process.env);
    } catch (error) {
      Effect.runSync(
        Effect.logWarning("Hub APNs 未配置", {
          reason: error instanceof Error ? error.message : "配置无效",
        }),
      );
    }

  const poolMax = Number(process.env.HUB_DATABASE_POOL_MAX ?? "");
  const drainMs = Number(process.env.HUB_SHUTDOWN_DRAIN_MS ?? "10000");
  const server = await startHubServer({
    databaseUrl,
    ...(Number.isInteger(poolMax) && poolMax > 0 ? { databasePoolMax: poolMax } : {}),
    inviteCode: process.env.HUB_INVITE_CODE?.trim() ?? "",
    host: process.env.HUB_HOST ?? "127.0.0.1",
    port: Number(process.env.HUB_PORT ?? "4300"),
    ...(process.env.HUB_HEADLESS_RUNTIME_ARCHIVE?.trim()
      ? { headlessRuntimeArchivePath: process.env.HUB_HEADLESS_RUNTIME_ARCHIVE.trim() }
      : {}),
    ...(process.env.HUB_PUBLIC_BASE_URL?.trim()
      ? { publicHubBaseUrl: process.env.HUB_PUBLIC_BASE_URL.trim() }
      : {}),
    ...(apns ? { apns } : {}),
    ...(peerHost && peerToken ? { peer: { host: peerHost, token: peerToken } } : {}),
  });
  Effect.runSync(Effect.log(`Hub 已监听端口 ${server.port}`));

  const close = () => {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    void server
      .close({ drainMs: Number.isFinite(drainMs) && drainMs >= 0 ? drainMs : 0 })
      .catch((error: unknown) => {
        Effect.runSync(Effect.logError("Hub 关闭失败", error));
        process.exitCode = 1;
      });
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}
