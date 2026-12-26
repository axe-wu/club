import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as MobileOtaRoute from "./otaRoute.ts";

const makeOtaClient = Effect.fn("MobileOtaRouteTest.makeOtaClient")(function* (options?: {
  readonly staticDir?: string;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const layerApp = Layer.mergeAll(MobileOtaRoute.layer, ServerHttp.layerStaticAndDevRoute).pipe(
    Layer.provideMerge(NodeHttpPlatform.layer),
  );
  const baseLayer = HttpRouter.serve(layerApp, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provideMerge(
      ServerConfig.layer({
        ...config,
        ...(options?.staticDir ? { staticDir: options.staticDir } : {}),
      }),
    ),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  );
  const services = yield* Layer.build(
    options?.env
      ? baseLayer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env }))),
        )
      : baseLayer,
  );
  const client = Context.get(services, HttpClient.HttpClient);
  return (resource: string, requestOptions?: HttpClientRequest.Options) =>
    client.execute(
      HttpClientRequest.make(requestOptions?.method ?? "GET")(resource, requestOptions),
    );
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mobile-ota-route-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("mobile OTA route", (it) => {
  it.effect(
    "serves Expo Updates v1 multipart manifests, noUpdateAvailable directives, and safe immutable assets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mobile-ota-static-" });
        yield* fs.writeFileString(path.join(staticDir, "index.html"), "<html>spa</html>");

        const otaRoot = path.join(config.baseDir, "downloads", "mobile");
        const runtimeVersion = "fp-abc123";
        yield* fs.makeDirectory(path.join(otaRoot, "manifests", runtimeVersion), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(otaRoot, "assets", "bundles"), { recursive: true });

        const manifestId = "11111111-2222-5333-8444-555555555555";
        yield* fs.writeFileString(
          path.join(otaRoot, "manifests", runtimeVersion, "ios.json"),
          JSON.stringify({ id: manifestId, runtimeVersion }),
        );
        yield* fs.writeFileString(
          path.join(otaRoot, "manifests", runtimeVersion, "ios.sig"),
          'sig="YWJj", keyid="main", alg="rsa-v1_5-sha256"',
        );
        yield* fs.writeFileString(path.join(otaRoot, "assets", "bundles", "ios.hbc"), "bytecode");

        const outsideFile = path.join(config.baseDir, "secret.js");
        yield* fs.writeFileString(outsideFile, "secret");
        yield* fs.symlink(outsideFile, path.join(otaRoot, "assets", "bundles", "escape.js"));

        const request = yield* makeOtaClient({ staticDir });

        const hit = yield* request("/downloads/mobile/manifest", {
          headers: {
            "expo-platform": "ios",
            "expo-runtime-version": runtimeVersion,
          },
        });
        expect(hit.status).toBe(200);
        expect(hit.headers["expo-protocol-version"]).toBe("1");
        expect(hit.headers["expo-sfv-version"]).toBe("0");
        expect(hit.headers["content-type"]).toContain("multipart/mixed; boundary=");
        const hitBody = yield* hit.text;
        expect(hitBody).toContain('name="manifest"');
        expect(hitBody).toContain(
          'expo-signature: sig="YWJj", keyid="main", alg="rsa-v1_5-sha256"',
        );
        expect(hitBody).toContain(manifestId);

        const current = yield* request("/downloads/mobile/manifest", {
          headers: {
            "expo-platform": "ios",
            "expo-runtime-version": runtimeVersion,
            "expo-current-update-id": manifestId,
          },
        });
        expect(current.status).toBe(200);
        expect(yield* current.text).toContain('"noUpdateAvailable"');

        const missingRuntime = yield* request("/downloads/mobile/manifest", {
          headers: {
            "expo-platform": "android",
            "expo-runtime-version": "other-fp",
          },
        });
        expect(missingRuntime.status).toBe(200);
        expect(yield* missingRuntime.text).toContain('"noUpdateAvailable"');

        const invalid = yield* request("/downloads/mobile/manifest", {
          headers: {
            "expo-platform": "ios",
            "expo-runtime-version": "../escape",
          },
        });
        expect(invalid.status).toBe(400);

        const asset = yield* request("/downloads/mobile/assets/bundles/ios.hbc");
        expect(asset.status).toBe(200);
        expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
        expect(yield* asset.text).toBe("bytecode");

        for (const badPath of [
          "/downloads/mobile/assets/bundles/escape.js",
          "/downloads/mobile/assets/..%2Fmanifests/fp-abc123/ios.json",
          "/downloads/mobile/assets/.hidden.js",
        ]) {
          const res = yield* request(badPath);
          expect(res.status, `expected 404 for ${badPath}`).toBe(404);
        }
      }),
  );

  it.effect("respects T3CODE_MOBILE_OTA_DIR override", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const overrideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mobile-ota-override-" });
      yield* fs.makeDirectory(path.join(overrideDir, "manifests", "fp-override"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(overrideDir, "manifests", "fp-override", "android.json"),
        JSON.stringify({
          id: "aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee",
          runtimeVersion: "fp-override",
        }),
      );

      const request = yield* makeOtaClient({ env: { T3CODE_MOBILE_OTA_DIR: overrideDir } });
      const res = yield* request("/downloads/mobile/manifest", {
        headers: {
          "expo-platform": "android",
          "expo-runtime-version": "fp-override",
        },
      });
      expect(res.status).toBe(200);
      expect(yield* res.text).toContain("aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee");
    }),
  );
});
