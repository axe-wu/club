import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";

export type ImageSize = { width: number; height: number };

export type EncodeCanvas = (
  canvas: OffscreenCanvas | HTMLCanvasElement,
  quality: number,
  mimeType: string,
) => Promise<Blob | null>;

interface Canvas2D {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
}

export function createCanvas(width: number, height: number): Canvas2D | null {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    return { canvas, context };
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  return { canvas, context };
}

export const encodeCanvasOnThisThread: EncodeCanvas = async (canvas, quality, mimeType) => {
  let blob: Blob | null;
  if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, quality));
  } else {
    blob = await (canvas as OffscreenCanvas).convertToBlob({ type: mimeType, quality });
  }
  return blob?.type === mimeType ? blob : null;
};

/** `null` when the image already fits, or the browser cannot draw or encode it. */
export async function fitImageToMaxEdge(
  file: Blob,
  mimeType: string,
  quality: number,
  encode: EncodeCanvas,
): Promise<{ blob: Blob; imageSize: ImageSize } | null> {
  const header = readImageDimensions(
    new Uint8Array(await file.slice(0, IMAGE_DIMENSIONS_HEADER_BYTES).arrayBuffer()),
  );
  if (!header || !fitImageAttachmentSize(header)) return null;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const imageSize = fitImageAttachmentSize(bitmap);
    if (!imageSize) return null;
    const target = createCanvas(imageSize.width, imageSize.height);
    if (!target) return null;
    target.context.imageSmoothingQuality = "high";
    target.context.drawImage(bitmap, 0, 0, imageSize.width, imageSize.height);
    const blob = await encode(target.canvas, quality, mimeType);
    return blob ? { blob, imageSize } : null;
  } finally {
    bitmap.close();
  }
}

export async function renderThumbnailFromBitmap(
  bitmap: ImageBitmap,
  encode: EncodeCanvas,
): Promise<Blob | null> {
  const side = Math.min(bitmap.width, bitmap.height);
  if (side <= 0) return null;
  const dimension = Math.min(256, side);
  const surface = createCanvas(dimension, dimension);
  if (!surface) return null;
  surface.context.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    dimension,
    dimension,
  );
  return encode(surface.canvas, 1, "image/png");
}

export async function renderThumbnail(file: Blob, encode: EncodeCanvas): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file);
  try {
    return await renderThumbnailFromBitmap(bitmap, encode);
  } finally {
    bitmap.close();
  }
}
