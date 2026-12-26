// @effect-diagnostics nodeBuiltinImport:off - Tests inspect isolated staged files, never the real clipboard.
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

const { write, has } = vi.hoisted(() => ({
  write: vi.fn(async (_items: Array<{ formats: Record<string, string> }>) => {}),
  has: vi.fn(async () => false),
}));

vi.mock("electron", () => ({
  app: { whenReady: () => Promise.resolve() },
  BrowserWindow: { getFocusedWindow: () => ({}) },
  ClipboardItem: class {
    readonly formats: Record<string, string>;
    constructor(formats: Record<string, string>) {
      this.formats = formats;
    }
  },
  clipboard: { write, has },
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { copyFile, removeStaleFileCopies } from "./copyFile.ts";

it.effect(
  "copies regular staged bytes and cleans failed copies without touching a prior copy",
  () =>
    Effect.gen(function* () {
      write.mockClear();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const environment = {
        platform: "linux",
        stateDir,
      } as DesktopEnvironment.DesktopEnvironment["Service"];
      const run = (input: unknown) =>
        copyFile
          .handler(input)
          .pipe(Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment));

      const root = path.join(stateDir, "clipboard-files");
      assert.strictEqual(
        yield* run({ url: "https://example.test/file", path: stateDir }),
        "failed",
      );
      assert.isFalse(yield* fs.exists(root));

      const bytes = new Uint8Array([0, 255, 0, 13, 10]);
      assert.strictEqual(yield* run({ name: "../明細.csv", bytes }), "copied");
      const uri = write.mock.calls[0]?.[0][0]?.formats["text/uri-list"];
      assert.isString(uri);
      const copy = NodeURL.fileURLToPath(uri!);
      assert.strictEqual(path.basename(copy), ".._明細.csv");
      assert.strictEqual(path.dirname(path.dirname(copy)), yield* fs.realPath(root));
      assert.deepEqual(new Uint8Array(yield* fs.readFile(copy)), bytes);
      assert.strictEqual(
        write.mock.calls[0]?.[0][0]?.formats[
          'electron application/osclipboard;format="x-special/gnome-copied-files"'
        ],
        `copy\n${uri}`,
      );

      write.mockRejectedValueOnce(new Error("Synthetic clipboard failure"));
      assert.strictEqual(yield* run({ name: "empty.csv", bytes: new Uint8Array() }), "failed");
      assert.deepEqual(yield* fs.readDirectory(root), [path.basename(path.dirname(copy))]);

      const stale = yield* fs.makeTempDirectory({ directory: root, prefix: "copy-" });
      const unrelated = path.join(root, "unrelated");
      yield* fs.makeDirectory(unrelated);
      yield* TestClock.setTime(2 * 60 * 60 * 1000);
      const old = 0;
      yield* Effect.promise(() => NodeFSP.utimes(stale, old, old));
      const sweep = removeStaleFileCopies.pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          ...environment,
          platform: "darwin",
        }),
      );
      has.mockResolvedValueOnce(true);
      yield* sweep;
      assert.isTrue(yield* fs.exists(stale));
      yield* sweep;
      assert.isFalse(yield* fs.exists(stale));
      assert.isTrue(yield* fs.exists(copy));
      assert.isTrue(yield* fs.exists(unrelated));

      // Keep a write in flight while two later clicks queue. Only the last queued file should write.
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      write.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
      const previous = yield* run({ name: "previous.csv", bytes }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.promise(() => entered.promise);
      const superseded = yield* run({ name: "superseded.csv", bytes }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const latest = yield* run({ name: "latest.csv", bytes }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      release.resolve();
      assert.deepEqual(
        yield* Effect.all([Fiber.join(previous), Fiber.join(superseded), Fiber.join(latest)]),
        ["copied", "superseded", "copied"],
      );
      const lastUri = write.mock.lastCall?.[0][0]?.formats["text/uri-list"];
      assert.isTrue(lastUri?.endsWith("/latest.csv"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
