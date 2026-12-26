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
import * as DesktopUpdateFeedRoute from "./feedRoute.ts";

const makeFeedClient = Effect.fn("DesktopUpdateFeedRouteTest.makeFeedClient")(function* (options?: {
  readonly staticDir?: string;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const layerApp = Layer.mergeAll(
    DesktopUpdateFeedRoute.layer,
    ServerHttp.layerStaticAndDevRoute,
  ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));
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
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-update-feed-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("desktop update feed route", (it) => {
  it.effect("serves manifests, HEAD, and byte ranges without SPA fallback on missing files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-feed-static-" });
      yield* fs.writeFileString(path.join(staticDir, "index.html"), "<html>spa</html>");
      const updatesDir = path.join(config.baseDir, "downloads", "desktop");
      yield* fs.makeDirectory(updatesDir, { recursive: true });
      yield* fs.writeFileString(path.join(updatesDir, "latest-mac.yml"), "version: 0.1.11\n");
      yield* fs.writeFileString(path.join(updatesDir, "Club-0.1.11-arm64.zip"), "0123456789");
      yield* fs.writeFileString(path.join(updatesDir, "Club-android.apk"), "0123456789");
      yield* fs.writeFileString(path.join(updatesDir, "latest.yml"), "version: 0.2.37\n");

      yield* fs.writeFileString(path.join(updatesDir, "SHA256SUMS"), "checksum  Club.zip\n");
      yield* fs.writeFileString(path.join(updatesDir, "sha256sums-copy"), "not an update file");

      const request = yield* makeFeedClient({ staticDir });
      const checksums = yield* request("/downloads/desktop/SHA256SUMS");
      expect(checksums.status).toBe(200);
      expect(checksums.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(yield* checksums.text).toBe("checksum  Club.zip\n");
      expect((yield* request("/downloads/desktop/sha256sums-copy")).status).toBe(404);

      const manifest = yield* request("/downloads/desktop/latest-mac.yml");
      expect(manifest.status).toBe(200);
      expect(manifest.headers["cache-control"]).toBe("no-cache");
      expect(manifest.headers["content-type"]).toBe("text/yaml; charset=utf-8");
      expect(manifest.headers["x-content-type-options"]).toBe("nosniff");
      expect(yield* manifest.text).toBe("version: 0.1.11\n");

      const windows = yield* request("/downloads/desktop/current/latest.yml");
      expect(windows.status).toBe(200);
      expect(yield* windows.text).toBe("version: 0.2.37\n");

      const apkHead = yield* request("/downloads/desktop/Club-android.apk", { method: "HEAD" });
      expect(apkHead.status).toBe(200);
      expect(apkHead.headers["content-type"]).toBe("application/vnd.android.package-archive");
      expect(apkHead.headers["content-disposition"]).toBe("attachment");
      expect(apkHead.headers["content-length"]).toBe("10");
      const apkRange = yield* request("/downloads/desktop/Club-android.apk", {
        headers: { range: "bytes=0-1" },
      });
      expect(apkRange.status).toBe(206);
      expect(yield* apkRange.text).toBe("01");

      const head = yield* request("/downloads/desktop/Club-0.1.11-arm64.zip", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers["content-length"]).toBe("10");
      expect(head.headers["cache-control"]).toBe("public, max-age=3600");
      expect(yield* head.text).toBe("");

      const range = yield* request("/downloads/desktop/Club-0.1.11-arm64.zip", {
        headers: { range: "bytes=2-5" },
      });
      expect(range.status).toBe(206);
      expect(range.headers["content-range"]).toBe("bytes 2-5/10");
      expect(yield* range.text).toBe("2345");

      const multiRange = yield* request("/downloads/desktop/Club-0.1.11-arm64.zip", {
        headers: { range: "bytes=0-1, 7-9" },
      });
      expect(multiRange.status).toBe(206);
      expect(multiRange.headers["content-type"]).toMatch(/^multipart\/byteranges;\s*boundary=/i);
      const multiBody = yield* multiRange.text;
      expect(multiBody).toContain("Content-Range: bytes 0-1/10\r\n\r\n01");
      expect(multiBody).toContain("Content-Range: bytes 7-9/10\r\n\r\n789");

      const unsatisfiable = yield* request("/downloads/desktop/Club-0.1.11-arm64.zip", {
        headers: { range: "bytes=20-" },
      });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers["content-range"]).toBe("bytes */10");

      const missing = yield* request("/downloads/desktop/latest-linux.yml");
      expect(missing.status).toBe(404);
    }),
  );

  it.effect(
    "blocks path traversal, disallowed extensions, hidden files, and escaping symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const outsideDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-desktop-feed-outside-",
        });
        const secretFile = path.join(outsideDir, "secret.yml");
        yield* fs.writeFileString(secretFile, "secret: true\n");

        const updatesDir = path.join(config.baseDir, "downloads", "desktop");
        yield* fs.makeDirectory(updatesDir, { recursive: true });
        yield* fs.writeFileString(path.join(updatesDir, ".hidden.yml"), "hidden: 1\n");
        yield* fs.writeFileString(path.join(updatesDir, "state.sqlite"), "sqlite");
        yield* fs.symlink(secretFile, path.join(updatesDir, "escape.yml"));

        const request = yield* makeFeedClient();

        for (const candidate of [
          "/downloads/desktop/..%2Fsecret.yml",
          "/downloads/desktop/sub/latest-mac.yml",
          "/downloads/desktop/.hidden.yml",
          "/downloads/desktop/state.sqlite",
          "/downloads/desktop/escape.yml",
        ]) {
          const response = yield* request(candidate);
          expect(response.status, candidate).toBe(404);
        }
      }),
  );

  it.effect("supports overriding the updates root with T3CODE_DESKTOP_UPDATES_DIR", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const customDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-feed-custom-" });
      yield* fs.writeFileString(path.join(customDir, "latest-mac.yml"), "version: 9.9.9\n");

      const request = yield* makeFeedClient({
        env: { T3CODE_DESKTOP_UPDATES_DIR: customDir },
      });

      const response = yield* request("/downloads/desktop/latest-mac.yml");
      expect(response.status).toBe(200);
      expect(yield* response.text).toBe("version: 9.9.9\n");
    }),
  );
});
