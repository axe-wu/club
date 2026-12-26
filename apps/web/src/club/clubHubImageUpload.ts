import {
  normalizeHubImageDimensions,
  hubThumbnailSize,
  isClubHubImageAttachment,
} from "@t3tools/client-runtime/club-hub-attachments";
import { HUB_IMAGE_MAX_THUMBNAIL_BYTES, HUB_IMAGE_THUMBNAIL_MAX_EDGE } from "@t3tools/contracts";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";

import { createCanvas, encodeCanvasOnThisThread, type ImageSize } from "../lib/imageCanvas";

const THUMBNAIL_QUALITY_STEPS = [0.82, 0.7, 0.56] as const;

export interface PreparedHubUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
  readonly width?: number;
  readonly height?: number;
  readonly thumbnail?: Uint8Array;
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** Fast header-only dimension probe for optimistic placeholders before full upload preparation. */
export async function readHubImageHeaderDimensions(
  file: Blob,
  metadata: { readonly name: string; readonly mimeType: string },
): Promise<ImageSize | null> {
  if (!isClubHubImageAttachment(metadata)) return null;
  try {
    const header = new Uint8Array(await file.slice(0, IMAGE_DIMENSIONS_HEADER_BYTES).arrayBuffer());
    const parsed = readImageDimensions(header);
    return parsed ? normalizeHubImageDimensions(parsed.width, parsed.height) : null;
  } catch {
    return null;
  }
}

async function generateJpegThumbnail(
  bitmap: ImageBitmap,
  originalSizeBytes: number,
): Promise<Uint8Array | undefined> {
  const target = hubThumbnailSize(bitmap) ?? bitmap;
  const surface = createCanvas(target.width, target.height);
  if (!surface) return undefined;
  surface.context.fillStyle = "#ffffff";
  surface.context.fillRect(0, 0, target.width, target.height);
  surface.context.imageSmoothingQuality = "high";
  surface.context.drawImage(bitmap, 0, 0, target.width, target.height);

  for (const quality of THUMBNAIL_QUALITY_STEPS) {
    const blob = await encodeCanvasOnThisThread(surface.canvas, quality, "image/jpeg");
    if (!blob || blob.size === 0 || blob.size > HUB_IMAGE_MAX_THUMBNAIL_BYTES) continue;
    if (blob.size >= originalSizeBytes) return undefined;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (isJpegBytes(bytes)) return bytes;
  }
  return undefined;
}

/**
 * Prepares a Hub attachment for upload: preserves original bytes untouched, extracts original
 * pixel dimensions when readable, and generates an optional <= 640px / <= 256 KiB JPEG preview.
 */
export async function prepareHubAttachmentUploadFile(input: {
  readonly name: string;
  readonly mimeType: string;
  readonly file: Blob;
}): Promise<PreparedHubUploadFile> {
  const data = new Uint8Array(await input.file.arrayBuffer());
  if (!isClubHubImageAttachment(input)) {
    return { name: input.name, mimeType: input.mimeType, data };
  }

  let dimensions = (() => {
    const parsed = readImageDimensions(data.subarray(0, IMAGE_DIMENSIONS_HEADER_BYTES));
    return parsed ? normalizeHubImageDimensions(parsed.width, parsed.height) : null;
  })();

  if (
    dimensions !== null &&
    Math.max(dimensions.width, dimensions.height) <= HUB_IMAGE_THUMBNAIL_MAX_EDGE &&
    data.byteLength <= HUB_IMAGE_MAX_THUMBNAIL_BYTES
  ) {
    return {
      name: input.name,
      mimeType: input.mimeType,
      data,
      width: dimensions.width,
      height: dimensions.height,
    };
  }

  if (typeof createImageBitmap !== "function") {
    return {
      name: input.name,
      mimeType: input.mimeType,
      data,
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    };
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(input.file, { imageOrientation: "from-image" });
    const decodedDimensions = normalizeHubImageDimensions(bitmap.width, bitmap.height);
    if (decodedDimensions !== null) dimensions = decodedDimensions;
    const shouldGenerateThumbnail =
      dimensions === null ||
      Math.max(dimensions.width, dimensions.height) > HUB_IMAGE_THUMBNAIL_MAX_EDGE ||
      data.byteLength > HUB_IMAGE_MAX_THUMBNAIL_BYTES;
    const thumbnail = shouldGenerateThumbnail
      ? await generateJpegThumbnail(bitmap, data.byteLength)
      : undefined;
    return {
      name: input.name,
      mimeType: input.mimeType,
      data,
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    };
  } catch {
    return {
      name: input.name,
      mimeType: input.mimeType,
      data,
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    };
  } finally {
    bitmap?.close();
  }
}
