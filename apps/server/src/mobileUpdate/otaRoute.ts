/**
 * 移动端自托管 OTA（Expo Updates Protocol v1）只读分发路由。
 * 供 UAT 等环境的 expo-updates 拉取 /downloads/mobile/manifest 与 /downloads/mobile/assets/*。
 *
 * @module mobileUpdate/otaRoute
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";

const MOBILE_OTA_ROUTE_PREFIX = "/downloads/mobile";
const MOBILE_OTA_BOUNDARY = "club-expo-updates-v1";
const ALLOWED_PLATFORMS = new Set(["ios", "android"]);
const RUNTIME_VERSION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const NO_UPDATE_DIRECTIVE_JSON = '{"type":"noUpdateAvailable"}';
const INVALID_MANIFEST_REQUEST_JSON = '{"error":"Invalid expo-platform or expo-runtime-version"}';
const OtaManifestJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.String),
  }),
);
const decodeOtaManifest = Schema.decodeUnknownOption(OtaManifestJsonSchema);

const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".hbc": "application/javascript",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
};

const isWithinRoot = (
  path: Path.Path,
  rootRealPath: string,
  candidateRealPath: string,
): boolean => {
  const relative = path.relative(rootRealPath, candidateRealPath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !relative.startsWith("../") &&
    !relative.startsWith("..\\") &&
    !path.isAbsolute(relative)
  );
};

const buildMultipartBody = (
  partName: "manifest" | "directive",
  payloadJson: string,
  signature?: string,
): string => {
  const lines = [
    `--${MOBILE_OTA_BOUNDARY}`,
    `Content-Disposition: form-data; name="${partName}"`,
    "Content-Type: application/json; charset=utf-8",
  ];
  if (signature) {
    lines.push(`expo-signature: ${signature}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n${payloadJson}\r\n--${MOBILE_OTA_BOUNDARY}--\r\n`;
};

const expoMultipartResponse = (body: string) =>
  HttpServerResponse.text(body, {
    status: 200,
    contentType: `multipart/mixed; boundary=${MOBILE_OTA_BOUNDARY}`,
    headers: {
      "Cache-Control": "private, max-age=0, no-store",
      "expo-protocol-version": "1",
      "expo-sfv-version": "0",
      "X-Content-Type-Options": "nosniff",
    },
  });

const resolveMobileOtaRootDir = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const overrideDir = yield* Config.String("T3CODE_MOBILE_OTA_DIR").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const trimmedOverride = Option.getOrUndefined(overrideDir)?.trim();
  return trimmedOverride && trimmedOverride.length > 0
    ? trimmedOverride
    : path.join(serverConfig.baseDir, "downloads", "mobile");
});

const handleMobileOtaRequest = Effect.fn("mobileUpdate.otaRoute.handle")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configuredRoot = yield* resolveMobileOtaRootDir;
  const rootRealPath = yield* fileSystem
    .realPath(configuredRoot)
    .pipe(Effect.orElseSucceed(() => null));
  if (rootRealPath === null) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const pathname = url.value.pathname;
  if (pathname === `${MOBILE_OTA_ROUTE_PREFIX}/manifest`) {
    const platform = (
      request.headers["expo-platform"] ??
      url.value.searchParams.get("platform") ??
      ""
    )
      .trim()
      .toLowerCase();
    const runtimeVersion = (
      request.headers["expo-runtime-version"] ??
      url.value.searchParams.get("runtimeVersion") ??
      ""
    ).trim();
    const currentUpdateId = (request.headers["expo-current-update-id"] ?? "").trim();

    if (
      !ALLOWED_PLATFORMS.has(platform) ||
      !RUNTIME_VERSION_RE.test(runtimeVersion) ||
      runtimeVersion === "." ||
      runtimeVersion === ".."
    ) {
      return HttpServerResponse.text(INVALID_MANIFEST_REQUEST_JSON, {
        status: 400,
        contentType: "application/json; charset=utf-8",
        headers: { "Cache-Control": "no-store" },
      });
    }

    const manifestCandidate = path.join(
      rootRealPath,
      "manifests",
      runtimeVersion,
      `${platform}.json`,
    );
    const manifestRealPath = yield* fileSystem
      .realPath(manifestCandidate)
      .pipe(Effect.orElseSucceed(() => null));
    if (manifestRealPath === null || !isWithinRoot(path, rootRealPath, manifestRealPath)) {
      return expoMultipartResponse(buildMultipartBody("directive", NO_UPDATE_DIRECTIVE_JSON));
    }

    const manifestText = yield* fileSystem
      .readFileString(manifestRealPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (manifestText === null) {
      return HttpServerResponse.text("Internal Server Error", { status: 500 });
    }

    const decodedManifest = decodeOtaManifest(manifestText);
    if (Option.isNone(decodedManifest)) {
      return HttpServerResponse.text("Invalid OTA manifest", { status: 500 });
    }
    const parsedId = decodedManifest.value.id ?? null;

    if (currentUpdateId && parsedId === currentUpdateId) {
      return expoMultipartResponse(buildMultipartBody("directive", NO_UPDATE_DIRECTIVE_JSON));
    }

    const sigCandidate = path.join(rootRealPath, "manifests", runtimeVersion, `${platform}.sig`);
    const sigRealPath = yield* fileSystem
      .realPath(sigCandidate)
      .pipe(Effect.orElseSucceed(() => null));
    const signature =
      sigRealPath !== null && isWithinRoot(path, rootRealPath, sigRealPath)
        ? (yield* fileSystem
            .readFileString(sigRealPath)
            .pipe(Effect.orElseSucceed(() => ""))).trim()
        : "";

    return expoMultipartResponse(
      buildMultipartBody("manifest", manifestText, signature || undefined),
    );
  }

  const assetsPrefix = `${MOBILE_OTA_ROUTE_PREFIX}/assets/`;
  if (!pathname.startsWith(assetsPrefix)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const relPath = yield* Effect.try({
    try: () => decodeURIComponent(pathname.slice(assetsPrefix.length)),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

  if (
    relPath === null ||
    relPath.length === 0 ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath
      .split("/")
      .some(
        (segment) =>
          segment === "" || segment === "." || segment === ".." || segment.startsWith("."),
      )
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const assetsRealRoot = yield* fileSystem
    .realPath(path.join(rootRealPath, "assets"))
    .pipe(Effect.orElseSucceed(() => null));
  if (assetsRealRoot === null || !isWithinRoot(path, rootRealPath, assetsRealRoot)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const assetRealPath = yield* fileSystem
    .realPath(path.join(assetsRealRoot, relPath))
    .pipe(Effect.orElseSucceed(() => null));
  if (assetRealPath === null || !isWithinRoot(path, assetsRealRoot, assetRealPath)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const info = yield* fileSystem.stat(assetRealPath).pipe(Effect.orElseSucceed(() => null));
  if (info?.type !== "File") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const ext = path.extname(assetRealPath).toLowerCase();
  const contentType = ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") {
    headers["Content-Length"] = String(info.size);
    return HttpServerResponse.empty({ status: 200, headers });
  }

  return yield* HttpServerResponse.file(assetRealPath, {
    status: 200,
    headers,
  }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
  );
});

export const layer = HttpRouter.add(
  "GET",
  `${MOBILE_OTA_ROUTE_PREFIX}/*`,
  handleMobileOtaRequest(),
);
