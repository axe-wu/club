import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";

const decodeProduct = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ dataFolderName: Schema.String })),
);
export const discoverWorkBuddy = Effect.fn("discoverWorkBuddy")(function* (env: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const roots: string[] = [];
  if (platform === "darwin" && env.HOME) {
    roots.push("/Applications");
    roots.push(path.join(env.HOME, "Applications"));
  } else if (platform === "win32") {
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "Programs"));
    if (env.ProgramFiles) roots.push(env.ProgramFiles);
  }
  for (const root of roots) {
    for (const name of platform === "darwin"
      ? ["WorkBuddy"]
      : ["WorkBuddy", "WorkBuddyAI", "WorkBuddy AI"]) {
      const mac = platform === "darwin";
      const base = mac ? path.join(root, name + ".app", "Contents") : path.join(root, name);
      const cli = path.join(base, mac ? "Resources" : "resources", "app.asar.unpacked", "cli");
      const commandPath = mac
        ? path.join(base, "MacOS", "Electron")
        : path.join(base, name + ".exe");
      const entry = path.join(cli, "bin", "codebuddy");
      const installed = yield* Effect.gen(function* () {
        if (!(yield* fs.exists(commandPath)) || !(yield* fs.exists(entry))) return false;
        const product = yield* fs.readFileString(path.join(cli, "product.json"));
        return (yield* decodeProduct(product)).dataFolderName === ".workbuddy";
      }).pipe(Effect.orElseSucceed(() => false));
      if (installed)
        return {
          commandPath,
          commandArgs: [entry, "--acp"],
          authMethodId: "internal",
          source: "local" as const,
        };
    }
  }
});

// Lite builds print a gateway password before the first JSON-RPC response.
// Discard only the banner, before protocol parsing and protocol logging.
export const stripWorkBuddyBanner: NonNullable<AcpSpawnInput["transformStdout"]> = (stdout) =>
  stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.dropWhile((line) => !line.trimStart().startsWith("{")),
    Stream.map((line) => line + "\n"),
    Stream.encodeText,
  );
