import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  isEphemeralTempImagePath,
  MAX_CACHED_VIEWED_IMAGES_PER_THREAD,
  resolveCachedViewedImagePath,
  snapshotEphemeralViewedImage,
} from "./ViewedImageCache.ts";

describe("ViewedImageCache", () => {
  it.effect(
    "matches ephemeral temporary screenshot paths and ignores workspace or non-image files",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        assert.isTrue(
          isEphemeralTempImagePath(path, path.join(NodeOS.tmpdir(), "chrome_1234.png")),
        );
        assert.isTrue(isEphemeralTempImagePath(path, "/tmp/chrome_step_1.webp"));
        assert.isFalse(isEphemeralTempImagePath(path, "/workspace/repo/screens/shot.png"));
        assert.isFalse(isEphemeralTempImagePath(path, path.join(NodeOS.tmpdir(), "notes.txt")));
        assert.isFalse(isEphemeralTempImagePath(path, "relative/chrome_1.png"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "snapshots temporary viewed images, rejects protected symlinks, and evicts oldest past cap",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "club-viewed-state-" });
        const shotDir = yield* fs.makeTempDirectoryScoped({ prefix: "club-viewed-shot-" });
        const tempShot = path.join(shotDir, "chrome_test.png");
        const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
        yield* fs.writeFile(tempShot, pngBytes);

        // Symlink inside /tmp pointing into stateDir or a non-image file must be rejected.
        const secretTarget = path.join(stateDir, "secret.png");
        yield* fs.writeFile(secretTarget, pngBytes);
        const stateSymlink = path.join(shotDir, "escape_state.png");
        yield* fs.symlink(secretTarget, stateSymlink);
        assert.isFalse(
          yield* snapshotEphemeralViewedImage({
            stateDir,
            threadId: "thread-36",
            sourcePath: stateSymlink,
          }),
        );

        const nonImageTarget = path.join(shotDir, "secret.txt");
        yield* fs.writeFile(nonImageTarget, new TextEncoder().encode("secret"));
        const nonImageSymlink = path.join(shotDir, "escape_txt.png");
        yield* fs.symlink(nonImageTarget, nonImageSymlink);
        assert.isFalse(
          yield* snapshotEphemeralViewedImage({
            stateDir,
            threadId: "thread-36",
            sourcePath: nonImageSymlink,
          }),
        );

        const saved = yield* snapshotEphemeralViewedImage({
          stateDir,
          threadId: "thread-36",
          sourcePath: tempShot,
        });
        assert.isTrue(saved);

        yield* fs.remove(tempShot);
        assert.isFalse(yield* fs.exists(tempShot));

        const cachedPath = yield* resolveCachedViewedImagePath({
          stateDir,
          threadId: "thread-36",
          sourcePath: tempShot,
        });
        assert.isNotNull(cachedPath);
        assert.deepEqual(yield* fs.readFile(cachedPath!), pngBytes);

        assert.isNull(
          yield* resolveCachedViewedImagePath({
            stateDir,
            threadId: "thread-other",
            sourcePath: tempShot,
          }),
        );

        // Reaching the per-thread cap still allows overwriting an existing entry and evicts oldest for new entries.
        const capThreadId = "thread-cap";
        const firstShot = path.join(shotDir, "cap_0.png");
        for (let i = 0; i < MAX_CACHED_VIEWED_IMAGES_PER_THREAD; i += 1) {
          const shotPath = path.join(shotDir, `cap_${i}.png`);
          yield* fs.writeFile(shotPath, new Uint8Array([137, 80, 78, 71, i]));
          assert.isTrue(
            yield* snapshotEphemeralViewedImage({
              stateDir,
              threadId: capThreadId,
              sourcePath: shotPath,
            }),
          );
        }
        const updatedFirstBytes = new Uint8Array([137, 80, 78, 71, 99, 100]);
        yield* fs.writeFile(firstShot, updatedFirstBytes);
        assert.isTrue(
          yield* snapshotEphemeralViewedImage({
            stateDir,
            threadId: capThreadId,
            sourcePath: firstShot,
          }),
        );
        const updatedFirstCached = yield* resolveCachedViewedImagePath({
          stateDir,
          threadId: capThreadId,
          sourcePath: firstShot,
        });
        assert.isNotNull(updatedFirstCached);
        assert.deepEqual(yield* fs.readFile(updatedFirstCached!), updatedFirstBytes);

        const overflowShot = path.join(shotDir, "cap_overflow.png");
        yield* fs.writeFile(overflowShot, new Uint8Array([137, 80, 78, 71, 255]));
        assert.isTrue(
          yield* snapshotEphemeralViewedImage({
            stateDir,
            threadId: capThreadId,
            sourcePath: overflowShot,
          }),
        );
        assert.isNotNull(
          yield* resolveCachedViewedImagePath({
            stateDir,
            threadId: capThreadId,
            sourcePath: overflowShot,
          }),
        );
        const cacheDir = path.dirname(updatedFirstCached!);
        const remainingEntries = yield* fs.readDirectory(cacheDir);
        assert.equal(remainingEntries.length, MAX_CACHED_VIEWED_IMAGES_PER_THREAD);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
