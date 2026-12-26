// @effect-diagnostics nodeBuiltinImport:off -- 用临时密钥验证签名编码。
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp2 from "node:http2";
import { expect, it, vi } from "vite-plus/test";
import {
  makeApnsProviderToken,
  makeApnsSender,
  makeHttp2ApnsTransport,
  readApnsConfig,
  type ApnsTransport,
} from "./apns.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const env = { APNS_TEAM_ID: "test-team", APNS_KEY_ID: "test-key", APNS_PRIVATE_KEY: pem };

it("三种私钥格式都生成可验证的 ES256 JWT，缓存到换签窗口为止", () => {
  for (const key of [pem, pem.replaceAll("\n", "\\n"), Buffer.from(pem).toString("base64")]) {
    const config = readApnsConfig({ ...env, APNS_PRIVATE_KEY: key });
    expect(config.bundleId).toBe("dev.club.ios");
    const issue = makeApnsProviderToken(config);
    const timestamp = 1_800_000_000;
    const token = issue(timestamp);
    const [header, claims, signature] = token.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: env.APNS_KEY_ID,
    });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      iss: env.APNS_TEAM_ID,
      iat: timestamp,
    });
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(header + "." + claims),
        {
          key: publicKey,
          dsaEncoding: "ieee-p1363",
        },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(issue(timestamp + 2999)).toBe(token);
    expect(issue(timestamp + 3000)).not.toBe(token);
  }
  expect(() => readApnsConfig({ APNS_KEY_ID: env.APNS_KEY_ID })).toThrow("缺少");
  expect(() => readApnsConfig({ ...env, APNS_PRIVATE_KEY: "invalid" })).toThrow("P-256");
  expect(() => readApnsConfig({ ...env, APNS_BUNDLE_ID: "invalid/bundle" })).toThrow(
    "APNS_BUNDLE_ID",
  );
});

it("按设备环境路由，按通知种类构造系统提示和跳转标识，只清理失效设备", async () => {
  const transport = vi
    .fn<ApnsTransport>()
    .mockResolvedValueOnce({ status: 200 })
    .mockResolvedValueOnce({ status: 410 })
    .mockResolvedValueOnce({ status: 400, reason: "BadDeviceToken" })
    .mockResolvedValueOnce({ status: 400, reason: "DeviceTokenNotForTopic" })
    .mockResolvedValueOnce({ status: 400, reason: "Unregistered" })
    .mockResolvedValueOnce({ status: 403, reason: "ExpiredProviderToken" });
  const send = makeApnsSender(
    readApnsConfig({ ...env, APNS_BUNDLE_ID: "dev.club.test" }),
    transport,
  );
  const remove = vi.fn(async () => {});
  const target = {
    deviceId: "device",
    pushToken: "a".repeat(64),
    apsEnvironment: "development",
  } as const;
  const approval = {
    kind: "approval",
    title: "审批",
    subtitle: "待审批 · 执行命令",
    body: "请确认",
    roomId: "room/1",
  } as const;
  const completed = {
    kind: "completed",
    title: "完成",
    body: "请查看",
    environmentId: "node",
    threadId: "thread/1",
  } as const;
  await send(target, approval, remove);
  const [sandbox, headers, alert] = transport.mock.calls[0]!;
  expect(sandbox).toBe("https://api.sandbox.push.apple.com");
  expect(headers).toMatchObject({
    ":method": "POST",
    ":path": "/3/device/" + target.pushToken,
    "apns-topic": "dev.club.test",
    "apns-push-type": "alert",
    authorization: expect.stringMatching(/^bearer /),
  });
  expect(JSON.parse(alert)).toEqual({
    aps: {
      alert: { title: "审批", subtitle: "待审批 · 执行命令", body: "请确认" },
      sound: "default",
      "thread-id": "/club/rooms/room%2F1",
      "interruption-level": "time-sensitive",
      "mutable-content": 1,
    },
    clubNotificationKind: "approval",
    clubNotificationStyle: "default",
    deepLink: "/club/rooms/room%2F1",
    roomId: "room/1",
  });
  expect(remove).not.toHaveBeenCalled();
  await send({ ...target, apsEnvironment: "production" }, completed, remove);
  const [production, , result] = transport.mock.calls[1]!;
  expect(production).toBe("https://api.push.apple.com");
  expect(JSON.parse(result)).toMatchObject({
    aps: { "interruption-level": "active" },
    clubNotificationKind: "completed",
    deepLink: "/threads/node/thread%2F1",
    environmentId: "node",
    threadId: "thread/1",
  });
  for (let index = 0; index < 3; index++) await send(target, completed, remove);
  await expect(send(target, completed, remove)).rejects.toThrow("HTTP 403");
  expect(remove.mock.calls).toEqual([["device"], ["device"], ["device"], ["device"]]);
});

it("APNs 复用同一条 HTTP/2 连接并限制并发请求数", async () => {
  const server = NodeHttp2.createServer();
  let sessions = 0;
  let inFlight = 0;
  let peak = 0;
  const held: Array<() => void> = [];
  server.on("session", () => {
    sessions += 1;
  });
  server.on("stream", (stream) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    const respond = () => {
      inFlight -= 1;
      stream.respond({ ":status": 200 });
      stream.end();
    };
    held.push(respond);
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const { port } = server.address() as { port: number };
  const transport = makeHttp2ApnsTransport({ maxConcurrent: 2 });
  try {
    const sends = Array.from({ length: 5 }, (_, index) =>
      transport(
        `http://127.0.0.1:${port}`,
        { ":method": "POST", ":path": `/3/device/${index}` },
        "{}",
      ),
    );
    // 等服务端积压到上限再放行一个，第三个请求要等名额释放才发出。
    for (let remaining = 5; remaining > 0; remaining -= 1) {
      while (held.length < Math.min(2, remaining)) {
        await NodeEvents.EventEmitter.once(server, "stream");
      }
      held.shift()!();
    }
    expect(await Promise.all(sends)).toEqual(Array.from({ length: 5 }, () => ({ status: 200 })));
    expect(sessions).toBe(1);
    expect(peak).toBe(2);
  } finally {
    transport.close();
    server.close();
  }
});

it("私聊推送携带通信样式与 PNG 头像，按设备 bundleId 发送 topic，并附带 focusSeq 但保持 thread-id 稳定", async () => {
  const transport = vi.fn<ApnsTransport>().mockResolvedValue({ status: 200 });
  const send = makeApnsSender(
    readApnsConfig({ ...env, APNS_BUNDLE_ID: "dev.club.ios" }),
    transport,
    { publicApiBaseUrl: "https://club.example.test/club/api/hub" },
  );
  const remove = vi.fn(async () => {});
  await send(
    {
      deviceId: "dev-iphone",
      pushToken: "b".repeat(64),
      bundleId: "dev.club.ios.dev",
      apsEnvironment: "development",
    },
    {
      kind: "message",
      title: "A酱",
      body: "修好了",
      roomId: "room/42",
      focusSeq: 99,
      sender: {
        id: "agent:a-chan",
        name: "A酱",
        avatarUrl: "/avatars/v1/clay/clay-01.svg",
      },
    },
    remove,
  );
  const [, headers, rawPayload] = transport.mock.calls[0]!;
  expect(headers["apns-topic"]).toBe("dev.club.ios.dev");
  expect(JSON.parse(rawPayload)).toEqual({
    aps: {
      alert: { title: "A酱", body: "修好了" },
      sound: "default",
      "thread-id": "/club/rooms/room%2F42",
      "interruption-level": "active",
      "mutable-content": 1,
    },
    clubNotificationKind: "message",
    clubNotificationStyle: "communication",
    deepLink: "/club/rooms/room%2F42?focusSeq=99",
    focusSeq: 99,
    roomId: "room/42",
    clubSender: {
      id: "agent:a-chan",
      name: "A酱",
      avatarUrl: "https://club.example.test/club/api/hub/avatars/v1/clay/clay-01.png",
    },
  });
});
