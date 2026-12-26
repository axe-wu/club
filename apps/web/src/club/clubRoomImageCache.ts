import { createClubHubAttachmentFileCache } from "@t3tools/client-runtime/club-hub-attachments";

const MAX_ROOM_IMAGE_CACHE_ENTRIES = 96;
const MAX_ROOM_VIDEO_CACHE_ENTRIES = 12;

export type RoomImageVariant = "thumbnail" | "original";

export function roomImageCacheKey(
  roomId: string,
  attachmentId: string,
  variant: RoomImageVariant,
): string {
  return `${roomId}:${attachmentId}:${variant}`;
}

export function roomVideoCacheKey(roomId: string, attachmentId: string): string {
  return `${roomId}:${attachmentId}`;
}

export const roomImageCache = createClubHubAttachmentFileCache(MAX_ROOM_IMAGE_CACHE_ENTRIES);
export const roomVideoCache = createClubHubAttachmentFileCache(MAX_ROOM_VIDEO_CACHE_ENTRIES);

export function createBlobCachedFile(blob: Blob) {
  const uri = URL.createObjectURL(blob);
  return {
    uri,
    dispose: () => URL.revokeObjectURL(uri),
  };
}

export function seedRoomImageCache(
  roomId: string,
  attachmentId: string,
  variant: RoomImageVariant,
  blob: Blob,
): Promise<string> {
  const key = roomImageCacheKey(roomId, attachmentId, variant);
  return roomImageCache.load(key, async () => createBlobCachedFile(blob));
}

export function clearRoomAttachmentCaches(): void {
  roomImageCache.clear();
  roomVideoCache.clear();
}
