/**
 * 桌面端通用更新源（generic provider）只读分发路由。
 * 供 UAT 等环境的 electron-updater 拉取 latest*.yml、*.blockmap 及安装包，支持 HEAD 与 Range 断点/差分下载。
 *
 * @module desktopUpdate/feedRoute
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";

const DESKTOP_UPDATES_ROUTE_PREFIX = "/downloads/desktop";
const MAX_MULTIPART_RANGES = 1024;
const MULTIPART_BOUNDARY = "club-desktop-update-byteranges";

const ALLOWED_UPDATE_FILE_EXTENSIONS = [
  ".yml",
  ".yaml",
  ".blockmap",
  ".zip",
  ".dmg",
  ".exe",
  ".apk",
  ".appimage",
  ".deb",
  ".tar.gz",
  ".sha256",
  ".txt",
] as const;

const isManifestFileName = (fileName: string): boolean => {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".yml") || lower.endsWith(".yaml");
};

const isAllowedDesktopUpdateFileName = (fileName: string): boolean => {
  if (
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    fileName.startsWith(".") ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("\0")
  ) {
    return false;
  }
  const lower = fileName.toLowerCase();
  return (
    lower === "sha256sums" || ALLOWED_UPDATE_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext))
  );
};

const contentTypeForUpdateFile = (fileName: string): string => {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return "text/yaml; charset=utf-8";
  }
  if (lower === "sha256sums" || lower.endsWith(".txt") || lower.endsWith(".sha256")) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
};

interface ByteRangeSlice {
  readonly offset: bigint;
  readonly end: bigint;
  readonly bytesToRead: bigint;
  readonly contentRange: string;
}

type ParsedByteRanges =
  | { readonly _tag: "Single"; readonly slice: ByteRangeSlice }
  | { readonly _tag: "Multiple"; readonly slices: ReadonlyArray<ByteRangeSlice> }
  | { readonly _tag: "Unsatisfiable" };

function parseByteRangeSpec(spec: string, size: bigint): ByteRangeSlice | "unsatisfiable" | null {
  const match = /^(\d*)-(\d*)$/.exec(spec.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return "unsatisfiable";
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return "unsatisfiable";
  }
  return {
    offset: start,
    end,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

function parseByteRanges(header: string, size: bigint): ParsedByteRanges | null {
  const trimmed = header.trim();
  const prefixMatch = /^bytes=(.+)$/i.exec(trimmed);
  if (!prefixMatch?.[1]) return null;
  const rawSpecs = prefixMatch[1].split(",");
  if (rawSpecs.length === 0 || rawSpecs.length > MAX_MULTIPART_RANGES) {
    return null;
  }
  const slices: ByteRangeSlice[] = [];
  for (const spec of rawSpecs) {
    const parsed = parseByteRangeSpec(spec, size);
    if (parsed === null) return null;
    if (parsed === "unsatisfiable") continue;
    slices.push(parsed);
  }
  if (slices.length === 0) {
    return { _tag: "Unsatisfiable" };
  }
  if (slices.length === 1) {
    return { _tag: "Single", slice: slices[0]! };
  }
  return { _tag: "Multiple", slices };
}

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

const resolveUpdatesRootDir = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const overrideDir = yield* Config.String("T3CODE_DESKTOP_UPDATES_DIR").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const trimmedOverride = Option.getOrUndefined(overrideDir)?.trim();
  return trimmedOverride && trimmedOverride.length > 0
    ? trimmedOverride
    : path.join(serverConfig.baseDir, "downloads", "desktop");
});

const handleDesktopUpdateRequest = Effect.fn("desktopUpdate.feedRoute.handle")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const prefix = `${DESKTOP_UPDATES_ROUTE_PREFIX}/`;
  if (!url.value.pathname.startsWith(prefix)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const rawSegment = url.value.pathname.slice(prefix.length).replace(/^current\//, "");
  const fileName = yield* Effect.try({
    try: () => decodeURIComponent(rawSegment),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

  if (fileName === null || !isAllowedDesktopUpdateFileName(fileName)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configuredRoot = yield* resolveUpdatesRootDir;
  const rootRealPath = yield* fileSystem
    .realPath(configuredRoot)
    .pipe(Effect.orElseSucceed(() => null));
  if (rootRealPath === null) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const candidatePath = path.join(rootRealPath, fileName);
  const fileRealPath = yield* fileSystem
    .realPath(candidatePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (fileRealPath === null || !isWithinRoot(path, rootRealPath, fileRealPath)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const info = yield* fileSystem.stat(fileRealPath).pipe(Effect.orElseSucceed(() => null));
  if (info?.type !== "File") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": isManifestFileName(fileName) ? "no-cache" : "public, max-age=3600",
    "Content-Type": contentTypeForUpdateFile(fileName),
    "X-Content-Type-Options": "nosniff",
  };
  if (/\.(exe|apk)$/i.test(fileName)) headers["Content-Disposition"] = "attachment";
  const modifiedAt = Option.getOrUndefined(info.mtime);
  if (modifiedAt) {
    headers["Last-Modified"] = modifiedAt.toUTCString();
    headers.ETag = `W/"${info.size.toString(16)}-${modifiedAt.getTime().toString(16)}"`;
  }

  if (request.method === "HEAD") {
    headers["Content-Length"] = String(info.size);
    return HttpServerResponse.empty({ status: 200, headers });
  }

  const rangeHeader = request.headers.range;
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  if (rangeHeader && request.headers["if-range"] === undefined) {
    const parsedRanges = parseByteRanges(rangeHeader, info.size);
    if (parsedRanges?._tag === "Unsatisfiable") {
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${info.size}` },
      });
    }
    if (parsedRanges?._tag === "Single") {
      status = 206;
      offset = parsedRanges.slice.offset;
      bytesToRead = parsedRanges.slice.bytesToRead;
      headers["Content-Range"] = parsedRanges.slice.contentRange;
    } else if (parsedRanges?._tag === "Multiple") {
      const encoder = new TextEncoder();
      const partContentType = contentTypeForUpdateFile(fileName);
      const closing = encoder.encode(`\r\n--${MULTIPART_BOUNDARY}--\r\n`);
      const parts = parsedRanges.slices.map((slice, index) => {
        const preamble = encoder.encode(
          `${index === 0 ? "" : "\r\n"}--${MULTIPART_BOUNDARY}\r\nContent-Type: ${partContentType}\r\nContent-Range: ${slice.contentRange}\r\n\r\n`,
        );
        return { slice, preamble };
      });
      const totalLength =
        parts.reduce(
          (sum, part) => sum + BigInt(part.preamble.byteLength) + part.slice.bytesToRead,
          0n,
        ) + BigInt(closing.byteLength);
      const bodyStream = Stream.concat(
        Stream.fromIterable(parts).pipe(
          Stream.flatMap((part) =>
            Stream.concat(
              Stream.succeed(part.preamble),
              fileSystem.stream(fileRealPath, {
                offset: part.slice.offset,
                bytesToRead: part.slice.bytesToRead,
              }),
            ),
          ),
        ),
        Stream.succeed(closing),
      );
      return HttpServerResponse.stream(bodyStream, {
        status: 206,
        contentType: `multipart/byteranges; boundary=${MULTIPART_BOUNDARY}`,
        contentLength: Number(totalLength),
        headers: {
          ...headers,
          "Content-Type": `multipart/byteranges; boundary=${MULTIPART_BOUNDARY}`,
        },
      });
    }
  }

  return yield* HttpServerResponse.file(fileRealPath, {
    status,
    offset,
    bytesToRead,
    headers,
  }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
  );
});

export const layer = HttpRouter.add(
  "GET",
  `${DESKTOP_UPDATES_ROUTE_PREFIX}/*`,
  handleDesktopUpdateRequest(),
);
