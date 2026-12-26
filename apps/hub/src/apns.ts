// @effect-diagnostics nodeBuiltinImport:off -- APNs 使用 Node 的 HTTP/2 客户端和 ES256 签名。
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import type { HubPushDevice, HubPushNotificationKind } from "@t3tools/contracts";

import { resolvePushAvatarUrl } from "./avatars.ts";

export interface ApnsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly bundleId: string;
}

export function readApnsConfig(env: NodeJS.ProcessEnv): ApnsConfig {
  const teamId = env.APNS_TEAM_ID?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const value = env.APNS_PRIVATE_KEY?.trim();
  if (!teamId || !keyId || !value)
    throw new Error("缺少 APNS_TEAM_ID、APNS_KEY_ID 或 APNS_PRIVATE_KEY");
  const bundleId = env.APNS_BUNDLE_ID?.trim() || "dev.club.ios";
  if (!/^[A-Za-z0-9.-]{1,128}$/.test(bundleId)) throw new Error("APNS_BUNDLE_ID 无效");
  const pem = value.startsWith("-----BEGIN")
    ? value
    : Buffer.from(value, "base64").toString("utf8");
  let privateKey: NodeCrypto.KeyObject;
  try {
    privateKey = NodeCrypto.createPrivateKey(pem.replaceAll("\\n", "\n"));
    if (privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error();
  } catch {
    throw new Error("APNS_PRIVATE_KEY 必须是有效的 P-256 私钥");
  }
  return { teamId, keyId, privateKey, bundleId };
}

export function makeApnsProviderToken(config: ApnsConfig) {
  let cached: { issuedAt: number; token: string } | undefined;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "ES256", kid: config.keyId });
  // @effect-diagnostics-next-line globalDate:off -- JWT 适配器使用 APNs 要求的 Unix 秒。
  return (now = Math.floor(Date.now() / 1000)) => {
    if (cached && now >= cached.issuedAt && now - cached.issuedAt < 50 * 60) return cached.token;
    const input = `${header}.${encode({ iss: config.teamId, iat: now })}`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
      key: config.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    const token = `${input}.${signature.toString("base64url")}`;
    cached = { issuedAt: now, token };
    return token;
  };
}

export interface PushCommunicationSender {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl?: string;
}

export type PushNotice = {
  readonly kind: HubPushNotificationKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  /** 私聊推送（Agent 私聊、真人私聊、外派私聊）携带发言人信息；任务类推送不携带，保持展示 Club 图标。 */
  readonly sender?: PushCommunicationSender;
  /** Hub 房间内的目标消息序号，点开通知后自动滚动并高亮。 */
  readonly focusSeq?: number;
} & ({ readonly roomId: string } | { readonly environmentId: string; readonly threadId: string });

export type ApnsTarget = Pick<HubPushDevice, "deviceId" | "apsEnvironment"> & {
  readonly pushToken: string;
  readonly bundleId?: string;
};

export type ApnsTransport = (
  origin: string,
  headers: NodeHttp2.OutgoingHttpHeaders,
  payload: string,
) => Promise<{ readonly status: number; readonly reason?: string }>;

export type ApnsSender = (
  target: ApnsTarget,
  notice: PushNotice,
  removeInvalidDevice: (deviceId: string) => Promise<unknown>,
) => Promise<void>;

/**
 * 每个 APNs 地址复用一条 HTTP/2 长连接，避免每条推送都做一次 TLS 握手；
 * 并发请求数有上限，群里一次 @ 很多人时排队发送。连接出错、被对端关闭或空闲超时后下次请求重建。
 */
export function makeHttp2ApnsTransport(options?: {
  readonly maxConcurrent?: number;
  readonly idleTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}): ApnsTransport & { close(): void } {
  const maxConcurrent = options?.maxConcurrent ?? 32;
  const idleTimeoutMs = options?.idleTimeoutMs ?? 5 * 60_000;
  const requestTimeoutMs = options?.requestTimeoutMs ?? 5_000;
  const sessions = new Map<string, NodeHttp2.ClientHttp2Session>();
  const waiters: Array<() => void> = [];
  let active = 0;

  const session = (origin: string) => {
    const current = sessions.get(origin);
    if (current && !current.closed && !current.destroyed) return current;
    const created = NodeHttp2.connect(origin);
    const forget = () => {
      if (sessions.get(origin) === created) sessions.delete(origin);
    };
    created.on("error", forget);
    created.once("close", forget);
    created.once("goaway", forget);
    created.setTimeout(idleTimeoutMs, () => created.close());
    // 空闲连接不阻止进程退出。
    created.unref();
    sessions.set(origin, created);
    return created;
  };

  const acquire = async () => {
    if (active >= maxConcurrent) await new Promise<void>((resolve) => waiters.push(resolve));
    active += 1;
  };
  const release = () => {
    active -= 1;
    waiters.shift()?.();
  };

  const transport = async (
    origin: string,
    headers: NodeHttp2.OutgoingHttpHeaders,
    payload: string,
  ): Promise<{ readonly status: number; readonly reason?: string }> => {
    await acquire();
    try {
      return await new Promise((resolve, reject) => {
        const client = session(origin);
        const request = client.request(headers);
        let status = 0;
        let body = "";
        request.setEncoding("utf8");
        request.setTimeout(requestTimeoutMs, () => {
          request.close(NodeHttp2.constants.NGHTTP2_CANCEL);
          reject(new Error("APNs 请求超时"));
        });
        request.on("response", (responseHeaders) => {
          status = responseHeaders[":status"] ?? 0;
        });
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.once("error", reject);
        request.once("close", () => reject(new Error("APNs 连接提前关闭")));
        request.once("end", () => {
          try {
            const reason: unknown = body ? JSON.parse(body).reason : undefined;
            resolve({ status, ...(typeof reason === "string" ? { reason } : {}) });
          } catch {
            resolve({ status });
          }
        });
        request.end(payload);
      });
    } finally {
      release();
    }
  };
  return Object.assign(transport, {
    close() {
      for (const client of sessions.values()) client.close();
      sessions.clear();
    },
  });
}

export function makeApnsSender(
  config: ApnsConfig,
  transport: ApnsTransport = makeHttp2ApnsTransport(),
  options?: { readonly publicApiBaseUrl?: string },
): ApnsSender {
  const token = makeApnsProviderToken(config);
  return async (target, notice, removeInvalidDevice) => {
    const { kind, title, subtitle, body, sender, focusSeq, ...destination } = notice;
    const validFocusSeq =
      typeof focusSeq === "number" && Number.isSafeInteger(focusSeq) && focusSeq > 0
        ? focusSeq
        : undefined;
    const baseRoute =
      "roomId" in destination
        ? `/club/rooms/${encodeURIComponent(destination.roomId)}`
        : `/threads/${encodeURIComponent(destination.environmentId)}/${encodeURIComponent(destination.threadId)}`;
    const deepLink =
      "roomId" in destination && validFocusSeq !== undefined
        ? `${baseRoute}?focusSeq=${validFocusSeq}`
        : baseRoute;
    const resolvedAvatarUrl = sender
      ? resolvePushAvatarUrl(sender.avatarUrl, options?.publicApiBaseUrl)
      : undefined;
    const clubSender = sender
      ? {
          id: sender.id,
          name: sender.name,
          ...(resolvedAvatarUrl ? { avatarUrl: resolvedAvatarUrl } : {}),
        }
      : undefined;
    const payload = JSON.stringify({
      aps: {
        alert: { title, ...(subtitle ? { subtitle } : {}), body },
        sound: "default",
        "thread-id": baseRoute,
        "interruption-level": kind === "approval" ? "time-sensitive" : "active",
        "mutable-content": 1,
      },
      clubNotificationKind: kind,
      clubNotificationStyle: clubSender ? "communication" : "default",
      deepLink,
      ...(validFocusSeq !== undefined ? { focusSeq: validFocusSeq } : {}),
      ...(clubSender ? { clubSender } : {}),
      ...destination,
    });
    const topic = target.bundleId?.trim() || config.bundleId;
    const { status, reason } = await transport(
      target.apsEnvironment === "development"
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com",
      {
        ":method": "POST",
        ":path": `/3/device/${target.pushToken}`,
        authorization: `bearer ${token()}`,
        "content-type": "application/json",
        "apns-topic": topic,
        "apns-push-type": "alert",
      },
      payload,
    );
    if (status === 200) return;
    if (
      status === 410 ||
      (status === 400 &&
        (reason === "BadDeviceToken" ||
          reason === "Unregistered" ||
          reason === "DeviceTokenNotForTopic"))
    ) {
      await removeInvalidDevice(target.deviceId);
      return;
    }
    throw new Error(`APNs 请求失败（HTTP ${status}）`);
  };
}
