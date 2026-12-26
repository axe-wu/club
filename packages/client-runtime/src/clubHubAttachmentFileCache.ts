import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export interface ClubHubCachedFile {
  readonly uri: string;
  readonly dispose: () => void;
}

interface CacheEntry {
  readonly promise: Promise<string>;
  controller?: AbortController | undefined;
  file: ClubHubCachedFile | null;
}

type ImageLoader = (signal: AbortSignal) => Promise<ClubHubCachedFile>;
const downloads = Semaphore.makeUnsafe(4);

function downloadImage(create: ImageLoader, signal: AbortSignal) {
  const attempt = Effect.tryPromise({
    try: async (attemptSignal) => {
      const file = await create(attemptSignal);
      // Native file writes can finish even after the HTTP request is cancelled.
      if (attemptSignal.aborted) file.dispose();
      return file;
    },
    catch: (cause) => ({ _tag: "ImageDownloadError" as const, cause }),
  }).pipe(Effect.timeout("20 seconds"), downloads.withPermit);
  return Effect.runPromise(
    attempt.pipe(
      Effect.catch((error) => {
        const cause = error.cause;
        const status =
          cause && typeof cause === "object" && "status" in cause ? cause.status : undefined;
        if (
          typeof status === "number" &&
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 429
        )
          return Effect.fail(error);
        return Effect.andThen(Effect.sleep("500 millis"), attempt);
      }),
    ),
    { signal },
  );
}

export type ClubHubAttachmentFileCache = ReturnType<typeof createClubHubAttachmentFileCache>;

/** Evict idle files first. Mounted previews and pending writes can temporarily exceed the limit. */
export function createClubHubAttachmentFileCache(maxEntries: number) {
  const entries = new Map<string, CacheEntry>();
  const readers = new Map<string, number>();

  function invalidate(key: string, expectedUri?: string) {
    const entry = entries.get(key);
    if (!entry || (expectedUri !== undefined && entry.file?.uri !== expectedUri)) return;
    entries.delete(key);
    entry.controller?.abort();
    entry.file?.dispose();
  }

  function trim(justLoaded?: string) {
    if (entries.size <= maxEntries) return;
    for (const [key, entry] of entries) {
      if (key === justLoaded || !entry.file || readers.has(key)) continue;
      invalidate(key);
      if (entries.size <= maxEntries) break;
    }
  }

  function load(
    key: string,
    create: () => Promise<ClubHubCachedFile>,
    controller?: AbortController,
  ) {
    const existing = entries.get(key);
    if (existing) {
      entries.delete(key);
      entries.set(key, existing);
      return existing.promise;
    }
    const entry: CacheEntry = {
      controller,
      file: null,
      promise: create().then(
        (file) => {
          if (entries.get(key) !== entry) {
            file.dispose();
            throw new Error("Attachment load cancelled");
          }
          entry.controller = undefined;
          entry.file = file;
          entries.delete(key);
          entries.set(key, entry);
          trim(key);
          return file.uri;
        },
        (error: unknown) => {
          if (entries.get(key) === entry) entries.delete(key);
          throw error;
        },
      ),
    };
    entries.set(key, entry);
    return entry.promise;
  }

  return {
    getUri: (key: string) => entries.get(key)?.file?.uri ?? null,
    invalidate,
    clear() {
      for (const key of entries.keys()) invalidate(key);
    },
    retain(key: string) {
      readers.set(key, (readers.get(key) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = readers.get(key) ?? 0;
        if (count > 1) readers.set(key, count - 1);
        else {
          readers.delete(key);
          if (entries.get(key)?.controller) invalidate(key);
          trim();
        }
      };
    },
    load(key: string, create: () => Promise<ClubHubCachedFile>) {
      return load(key, create);
    },
    loadImage(key: string, create: ImageLoader) {
      const controller = new AbortController();
      return load(key, () => downloadImage(create, controller.signal), controller);
    },
  };
}
