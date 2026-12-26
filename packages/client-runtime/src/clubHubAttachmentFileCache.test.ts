import { describe, expect, it, vi } from "vite-plus/test";

import { createClubHubAttachmentFileCache } from "./clubHubAttachmentFileCache.ts";

function cachedFile(uri: string) {
  return { uri, dispose: vi.fn() };
}

describe("createClubHubAttachmentFileCache", () => {
  it("shares one load per key and exposes the uri once written", async () => {
    const cache = createClubHubAttachmentFileCache(2);
    const file = cachedFile("file:///a");
    const create = vi.fn(async () => file);

    const first = cache.load("a", create);
    const second = cache.load("a", create);
    expect(cache.getUri("a")).toBeNull();
    await expect(first).resolves.toBe("file:///a");
    await expect(second).resolves.toBe("file:///a");
    expect(create).toHaveBeenCalledTimes(1);
    expect(cache.getUri("a")).toBe("file:///a");
  });

  it("disposes the least recently used file when full", async () => {
    const cache = createClubHubAttachmentFileCache(2);
    const a = cachedFile("file:///a");
    const b = cachedFile("file:///b");
    const c = cachedFile("file:///c");
    await cache.load("a", async () => a);
    await cache.load("b", async () => b);
    await cache.load("a", async () => cachedFile("unused"));
    await cache.load("c", async () => c);

    expect(b.dispose).toHaveBeenCalledTimes(1);
    expect(a.dispose).not.toHaveBeenCalled();
    expect(cache.getUri("b")).toBeNull();
    expect(cache.getUri("a")).toBe("file:///a");
    expect(cache.getUri("c")).toBe("file:///c");
  });

  it("keeps pending writes and mounted previews usable under cache pressure", async () => {
    const cache = createClubHubAttachmentFileCache(1);
    const a = cachedFile("file:///a");
    let finishA: (file: typeof a) => void = () => undefined;
    const release = cache.retain("a");
    const releaseSecond = cache.retain("a");
    const pendingA = cache.load("a", () => new Promise((resolve) => (finishA = resolve)));
    await cache.load("b", async () => cachedFile("file:///b"));
    finishA(a);

    await expect(pendingA).resolves.toBe("file:///a");
    release();
    release(); // Abort and preview teardown can both release the same reader.
    await cache.load("c", async () => cachedFile("file:///c"));
    expect(a.dispose).not.toHaveBeenCalled();
    expect(cache.getUri("a")).toBe("file:///a");
    releaseSecond();
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(cache.getUri("a")).toBeNull();
  });

  it("bounds simultaneous image loads, cancels queued work and shares active readers", async () => {
    const cache = createClubHubAttachmentFileCache(8);
    const releases = Array.from({ length: 5 }, (_, i) => cache.retain(String(i)));
    const second = cache.retain("0");
    const gate = Promise.withResolvers<void>();
    const load = vi.fn(async () => {
      await gate.promise;
      return cachedFile("ready");
    });
    const pending = releases.map((_, i) => cache.loadImage(String(i), load));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    const cancelled = expect(pending[4]).rejects.toBeDefined();
    releases[4]!();
    releases[0]!();
    await cancelled;
    gate.resolve();
    await expect(Promise.all(pending.slice(0, 4))).resolves.toEqual(Array(4).fill("ready"));
    expect(load).toHaveBeenCalledTimes(4);
    second();
  });

  it("does not replace a fresh image with a cancelled write or stale decode error", async () => {
    const cache = createClubHubAttachmentFileCache(2);
    const release = cache.retain("a");
    const old = cachedFile("old");
    const pending = Promise.withResolvers<typeof old>();
    const load = vi.fn(() => pending.promise);
    const cancelled = expect(cache.loadImage("a", load)).rejects.toBeDefined();
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    release();
    const fresh = cachedFile("fresh");
    await cache.load("a", async () => fresh);
    pending.resolve(old);
    await cancelled;
    await vi.waitFor(() => expect(old.dispose).toHaveBeenCalledTimes(1));
    cache.invalidate("a", "old");
    expect(cache.getUri("a")).toBe("fresh");
    cache.invalidate("a", "fresh");
    expect(fresh.dispose).toHaveBeenCalledTimes(1);
    expect(cache.getUri("a")).toBeNull();
  });

  it("forgets a failed load so the next attempt retries", async () => {
    const cache = createClubHubAttachmentFileCache(2);
    await expect(
      cache.load("a", async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    await expect(cache.load("a", async () => cachedFile("file:///a"))).resolves.toBe("file:///a");
  });
});
