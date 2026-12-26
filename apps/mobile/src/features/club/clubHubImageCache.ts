import { createClubHubAttachmentFileCache } from "@t3tools/client-runtime/club-hub-attachments";

export interface MobileCachedAttachmentFile {
  readonly uri: string;
  readonly dispose: () => void;
}

const MAX_MOBILE_IMAGE_CACHE_ENTRIES = 48;
const MAX_MOBILE_VIDEO_CACHE_ENTRIES = 12;
// Only needs to outlive the full-screen document it was opened for.
const MAX_MOBILE_DOCUMENT_CACHE_ENTRIES = 8;

const STAGED_UPLOAD_DIR = "t3-hub-image-cache";

export type MobileRoomImageVariant = "thumbnail" | "original";

export function mobileRoomAttachmentCacheKey(roomId: string, attachmentId: string): string {
  return `${roomId}:${attachmentId}`;
}

export function mobileRoomImageCacheKey(
  roomId: string,
  attachmentId: string,
  variant: MobileRoomImageVariant,
): string {
  return `${roomId}:${attachmentId}:${variant}`;
}

export const mobileRoomImageCache = createClubHubAttachmentFileCache(
  MAX_MOBILE_IMAGE_CACHE_ENTRIES,
);
export const mobileRoomVideoCache = createClubHubAttachmentFileCache(
  MAX_MOBILE_VIDEO_CACHE_ENTRIES,
);
export const mobileRoomDocumentCache = createClubHubAttachmentFileCache(
  MAX_MOBILE_DOCUMENT_CACHE_ENTRIES,
);

function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1)?.trim() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_");
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned.slice(0, 120) : "attachment";
}

/**
 * Copies a local file URI (or writes raw bytes) into an owned disposable cache file so draft
 * cleanup or upload completion never deletes a file still referenced by cache or retry state.
 */
let nextStageSequence = 0;

function generateTempId(): string {
  nextStageSequence += 1;
  return `${Date.now().toString(36)}-${nextStageSequence.toString(36)}`;
}

let fileSystemModulePromise: Promise<typeof import("expo-file-system")> | null = null;
function loadFileSystem() {
  fileSystemModulePromise ??= import("expo-file-system");
  return fileSystemModulePromise;
}

export async function stageMobileAttachmentFile(input: {
  readonly uri?: string;
  readonly bytes?: Uint8Array;
  readonly name: string;
  readonly mimeType: string;
}): Promise<MobileCachedAttachmentFile> {
  if (input.bytes) {
    const { writeGeneratedAttachmentFile } = await import("../../lib/attachmentDownload");
    const written = await writeGeneratedAttachmentFile({
      bytes: input.bytes,
      attachment: { name: input.name, mimeType: input.mimeType },
    });
    return { uri: written.uri, dispose: written.dispose };
  }
  if (!input.uri) {
    throw new Error("Missing attachment source");
  }
  const { Directory, File, Paths } = await loadFileSystem();
  const root = new Directory(Paths.cache, STAGED_UPLOAD_DIR);
  root.create({ idempotent: true, intermediates: true });
  const dir = new Directory(root, generateTempId());
  dir.create();
  const target = new File(dir, sanitizeFileName(input.name));
  try {
    await new File(input.uri).copy(target);
  } catch (error) {
    try {
      if (dir.exists) dir.delete();
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
  let disposed = false;
  return {
    uri: target.uri,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        if (dir.exists) dir.delete();
      } catch {
        // Ignore cleanup failures.
      }
    },
  };
}

export function seedMobileRoomImageCache(
  roomId: string,
  attachmentId: string,
  variant: MobileRoomImageVariant,
  create: () => Promise<MobileCachedAttachmentFile>,
): Promise<string> {
  return mobileRoomImageCache.load(mobileRoomImageCacheKey(roomId, attachmentId, variant), create);
}

export function clearMobileRoomAttachmentCaches(): void {
  mobileRoomImageCache.clear();
  mobileRoomVideoCache.clear();
  mobileRoomDocumentCache.clear();
}
