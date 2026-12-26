import {
  normalizeHubImageDimensions,
  hubThumbnailSize,
  isClubHubImageAttachment,
} from "@t3tools/client-runtime/club-hub-attachments";
import { HUB_IMAGE_MAX_THUMBNAIL_BYTES, HUB_IMAGE_THUMBNAIL_MAX_EDGE } from "@t3tools/contracts";
import {
  type ImageDimensions,
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";

const THUMBNAIL_COMPRESS_STEPS = [0.8, 0.65, 0.5] as const;

export interface PreparedMobileHubUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly uri: string;
  readonly width?: number;
  readonly height?: number;
  readonly thumbnailUri?: string;
  readonly disposeThumbnail?: () => void;
}

async function readPrefixBytes(uri: string, maxBytes: number): Promise<Uint8Array | null> {
  if (!uri.startsWith("file:")) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const reader = new File(uri).open(FileMode.ReadOnly);
    try {
      const bytes = new Uint8Array(maxBytes);
      let total = 0;
      while (total < maxBytes) {
        const chunk = await reader.readBytes(maxBytes - total);
        if (chunk.byteLength === 0) break;
        bytes.set(chunk, total);
        total += chunk.byteLength;
      }
      return bytes.subarray(0, total);
    } finally {
      reader.close();
    }
  } catch {
    return null;
  }
}

async function isJpegFile(uri: string): Promise<boolean> {
  const prefix = await readPrefixBytes(uri, 3);
  if (!prefix || prefix.byteLength < 3) return false;
  return prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff;
}

function safeDeleteFileUri(uri: string): void {
  void import("expo-file-system")
    .then(({ File }) => {
      const file = new File(uri);
      if (file.exists) file.delete();
    })
    .catch(() => undefined);
}

export async function readMobileImageHeaderDimensions(
  uri: string,
  metadata: { readonly name: string; readonly mimeType: string },
): Promise<ImageDimensions | null> {
  if (!isClubHubImageAttachment(metadata)) return null;
  const header = await readPrefixBytes(uri, IMAGE_DIMENSIONS_HEADER_BYTES);
  if (!header) return null;
  const parsed = readImageDimensions(header);
  return parsed ? normalizeHubImageDimensions(parsed.width, parsed.height) : null;
}

/**
 * Prepares a mobile Hub attachment for upload: keeps the original file untouched, extracts
 * original pixel dimensions, and generates an optional <= 640px / <= 256 KiB JPEG thumbnail.
 */
export async function prepareMobileHubAttachmentUploadFile(input: {
  readonly name: string;
  readonly mimeType: string;
  readonly uri: string;
  readonly sizeBytes?: number;
}): Promise<PreparedMobileHubUploadFile> {
  if (!isClubHubImageAttachment(input)) {
    return { name: input.name, mimeType: input.mimeType, uri: input.uri };
  }

  let dimensions = await readMobileImageHeaderDimensions(input.uri, input);
  let originalSizeBytes = input.sizeBytes;
  if (originalSizeBytes === undefined) {
    try {
      const { File } = await import("expo-file-system");
      originalSizeBytes = new File(input.uri).size ?? undefined;
    } catch {
      originalSizeBytes = undefined;
    }
  }

  if (
    dimensions !== null &&
    Math.max(dimensions.width, dimensions.height) <= HUB_IMAGE_THUMBNAIL_MAX_EDGE &&
    originalSizeBytes !== undefined &&
    originalSizeBytes <= HUB_IMAGE_MAX_THUMBNAIL_BYTES
  ) {
    return {
      name: input.name,
      mimeType: input.mimeType,
      uri: input.uri,
      width: dimensions.width,
      height: dimensions.height,
    };
  }

  try {
    const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
    const { File } = await import("expo-file-system");
    let rendered = await ImageManipulator.manipulate(input.uri).renderAsync();
    try {
      const renderedDimensions = normalizeHubImageDimensions(rendered.width, rendered.height);
      if (renderedDimensions !== null) dimensions = renderedDimensions;

      const shouldGenerateThumbnail =
        dimensions === null ||
        Math.max(dimensions.width, dimensions.height) > HUB_IMAGE_THUMBNAIL_MAX_EDGE ||
        originalSizeBytes === undefined ||
        originalSizeBytes > HUB_IMAGE_MAX_THUMBNAIL_BYTES;
      if (!shouldGenerateThumbnail) {
        return {
          name: input.name,
          mimeType: input.mimeType,
          uri: input.uri,
          ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
        };
      }

      const targetSize = dimensions ? hubThumbnailSize(dimensions) : null;
      if (targetSize !== null) {
        const resized = await ImageManipulator.manipulate(rendered)
          .resize(targetSize)
          .renderAsync();
        rendered.release();
        rendered = resized;
      }

      for (const compress of THUMBNAIL_COMPRESS_STEPS) {
        const saved = await rendered.saveAsync({
          format: SaveFormat.JPEG,
          compress,
          base64: false,
        });
        const thumbSize = new File(saved.uri).size ?? 0;
        const validSize =
          thumbSize > 0 &&
          thumbSize <= HUB_IMAGE_MAX_THUMBNAIL_BYTES &&
          (originalSizeBytes === undefined || thumbSize < originalSizeBytes);
        if (validSize && (await isJpegFile(saved.uri))) {
          return {
            name: input.name,
            mimeType: input.mimeType,
            uri: input.uri,
            ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
            thumbnailUri: saved.uri,
            disposeThumbnail: () => safeDeleteFileUri(saved.uri),
          };
        }
        safeDeleteFileUri(saved.uri);
      }

      return {
        name: input.name,
        mimeType: input.mimeType,
        uri: input.uri,
        ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
      };
    } finally {
      rendered.release();
    }
  } catch {
    return {
      name: input.name,
      mimeType: input.mimeType,
      uri: input.uri,
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    };
  }
}
