// @effect-diagnostics nodeBuiltinImport:off -- 端到端验证 ClubHubRelay 转发请求的 DPoP URL 还原与防伪造。
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import { makeClubHubRelay } from "../club/ClubHubRelay.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import { SecretStorePersistError, ServerSecretStore } from "./ServerSecretStore.ts";
import { checkRequestDpopProof, mapDpopReplayStoreError } from "./dpop.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new SecretStorePersistError({
    resource: "DPoP proof",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "dpop-proof.bin",
    }),
  });

const makeMockHttpRequest = (input: {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | undefined>;
}): HttpServerRequest.HttpServerRequest =>
  ({
    method: input.method,
    url: input.url,
    originalUrl: `http://127.0.0.1:3773${input.url}`,
    headers: input.headers,
    protocol: "http",
    modify(patch: { readonly protocol?: string }) {
      return { ...this, ...patch };
    },
  }) as unknown as HttpServerRequest.HttpServerRequest;

describe("mapDpopReplayStoreError", () => {
  it("reports replay conflicts as invalid credentials", () => {
    const cause = storeFailure("AlreadyExists");
    const error = mapDpopReplayStoreError(cause);

    expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    if (error._tag === "ServerAuthInvalidCredentialError") {
      expect(error.cause).toBe(cause);
      expect(error.dpopFailureReason).toBe("replay");
    }
  });
});

describe("checkRequestDpopProof via ClubHubRelay", () => {
  it.live(
    "accepts DPoP proofs signed for the public Club Hub relay URL and rejects spoofed headers",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const relayBase = new URL("https://club.example.test/club/api/hub/relay/env-prod/");
        const publicTokenUrl = "https://club.example.test/club/api/hub/relay/env-prod/oauth/token";
        const key = makeDpopKey();
        const proof = key.sign({
          method: "POST",
          url: publicTokenUrl,
          token: "bootstrap-code",
          iat: Math.floor(now.epochMilliseconds / 1_000),
        });

        const relayedHeaders = yield* Effect.promise(async () => {
          const captured = Promise.withResolvers<NodeHttp.IncomingHttpHeaders>();
          const server = NodeHttp.createServer((request, response) => {
            captured.resolve(request.headers);
            response.writeHead(200);
            response.end();
          });
          server.listen(0, "127.0.0.1");
          await NodeEvents.EventEmitter.once(server, "listening");
          const { port } = server.address() as { port: number };
          const done = Promise.withResolvers<void>();
          const relay = makeClubHubRelay(port, relayBase, (frame) => {
            if (frame.type === "relay.http.response") done.resolve();
          });
          try {
            relay.receive({
              type: "relay.http.request",
              id: "dpop-proof-1",
              method: "POST",
              path: "/oauth/token",
              headers: { dpop: proof },
              body: "",
            });
            const headers = await captured.promise;
            await done.promise;
            return headers;
          } finally {
            relay.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        });

        const normalizedHeaders: Record<string, string | undefined> = Object.fromEntries(
          Object.entries(relayedHeaders).map(([name, value]) => [
            name,
            Array.isArray(value) ? value.join(", ") : value,
          ]),
        );

        const okResult = yield* checkRequestDpopProof({
          request: makeMockHttpRequest({
            method: "POST",
            url: "/oauth/token",
            headers: normalizedHeaders,
          }),
          expectedAccessToken: "bootstrap-code",
        });
        expect(okResult.thumbprint).toBe(key.thumbprint);

        // 伪造 x-club-relay-auth 不得绕过 DPoP URL 校验
        const spoofedExit = yield* Effect.exit(
          checkRequestDpopProof({
            request: makeMockHttpRequest({
              method: "POST",
              url: "/oauth/token",
              headers: {
                ...normalizedHeaders,
                "x-club-relay-auth": "forged",
              },
            }),
            expectedAccessToken: "bootstrap-code",
          }),
        );
        expect(Exit.isFailure(spoofedExit)).toBe(true);

        // 含 %3A 编码 threadId 的历史分页经原样透传可匹配 DPoP htu；若被网关提前解码为明文 : 则必报 request_mismatch
        const encodedHistoryPath =
          "/api/orchestration/threads/thread%3Amcp%3A123%3A0/history?limit=20";
        const publicHistoryUrl =
          "https://club.example.test/club/api/hub/relay/env-prod/api/orchestration/threads/thread%3Amcp%3A123%3A0/history";
        const historyProof = key.sign({
          method: "GET",
          url: publicHistoryUrl,
          token: "access-token-1",
          iat: Math.floor(now.epochMilliseconds / 1_000),
        });
        const encodedOk = yield* checkRequestDpopProof({
          request: makeMockHttpRequest({
            method: "GET",
            url: encodedHistoryPath,
            headers: {
              ...normalizedHeaders,
              dpop: historyProof,
            },
          }),
          expectedAccessToken: "access-token-1",
        });
        expect(encodedOk.thumbprint).toBe(key.thumbprint);

        const decodedMismatch = yield* Effect.exit(
          checkRequestDpopProof({
            request: makeMockHttpRequest({
              method: "GET",
              url: "/api/orchestration/threads/thread:mcp:123:0/history?limit=20",
              headers: {
                ...normalizedHeaders,
                dpop: historyProof,
              },
            }),
            expectedAccessToken: "access-token-1",
          }),
        );
        expect(Exit.isFailure(decodedMismatch)).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(
              ServerSecretStore,
              ServerSecretStore.of({
                directory: "/tmp",
                get: () => Effect.succeedNone,
                set: () => Effect.void,
                create: () => Effect.void,
                getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
                remove: () => Effect.void,
              }),
            ),
            Layer.succeed(
              Digest.Digest,
              Digest.Digest.of({
                digest: () => Effect.succeed(new Uint8Array(32)),
                digestHex: () => Effect.succeed("0".repeat(64)),
              }),
            ),
          ),
        ),
      ),
  );
});
