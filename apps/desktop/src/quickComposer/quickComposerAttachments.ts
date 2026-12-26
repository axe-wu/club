// @effect-diagnostics nodeBuiltinImport:off -- Desktop main process inspects user-selected local files for quick composer attachments.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type QuickComposerAttachmentInput,
} from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

export const QUICK_COMPOSER_MAX_ATTACHMENTS = 10;

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function inferMimeTypeFromPath(filePath: string): string {
  const ext = NodePath.extname(filePath).toLowerCase();
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

function createImagePreviewDataUrl(filePath: string): string | undefined {
  try {
    const image = Electron.nativeImage.createFromPath(filePath);
    if (image.isEmpty()) return undefined;
    const size = image.getSize();
    const maxDim = 96;
    const resized =
      size.width > maxDim || size.height > maxDim
        ? size.width >= size.height
          ? image.resize({ width: maxDim, quality: "good" })
          : image.resize({ height: maxDim, quality: "good" })
        : image;
    return resized.toDataURL();
  } catch {
    return undefined;
  }
}

export async function inspectLocalAttachmentPaths(
  filePaths: ReadonlyArray<string>,
  existingCount = 0,
): Promise<{
  readonly attachments: ReadonlyArray<QuickComposerAttachmentInput>;
  readonly warning: string | null;
}> {
  const attachments: QuickComposerAttachmentInput[] = [];
  const warnings: string[] = [];
  const remainingSlots = Math.max(0, QUICK_COMPOSER_MAX_ATTACHMENTS - existingCount);

  for (const rawPath of filePaths) {
    if (attachments.length >= remainingSlots) {
      warnings.push(
        m(msg("Up to {count} attachments can be sent at once."), {
          count: String(QUICK_COMPOSER_MAX_ATTACHMENTS),
        }),
      );
      break;
    }
    const filePath = rawPath.trim();
    if (!filePath) continue;
    try {
      const stat = await NodeFSP.stat(filePath);
      if (!stat.isFile()) {
        warnings.push(m(msg("Folders cannot be attached directly.")));
        continue;
      }
      if (stat.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        const name = NodePath.basename(filePath);
        warnings.push(m(msg("{name} exceeds the maximum attachment size."), { name }));
        continue;
      }
      const name = NodePath.basename(filePath) || "attachment";
      const mimeType = inferMimeTypeFromPath(filePath);
      const isImage = isImageMimeType(mimeType);
      const previewDataUrl = isImage ? createImagePreviewDataUrl(filePath) : undefined;
      attachments.push({
        id: NodeCrypto.randomUUID(),
        name,
        mimeType,
        sizeBytes: stat.size,
        kind: isImage ? "image" : "file",
        filePath,
        ...(previewDataUrl ? { previewDataUrl } : {}),
      });
    } catch {
      const name = NodePath.basename(filePath) || filePath;
      warnings.push(m(msg("Could not read file {name}."), { name }));
    }
  }

  return {
    attachments,
    warning: warnings.length > 0 ? warnings[0]! : null,
  };
}

const MAX_BASE64_CHARS = Math.ceil((PROVIDER_SEND_TURN_MAX_FILE_BYTES * 4) / 3) + 4;

async function readAttachmentBytes(attachment: QuickComposerAttachmentInput): Promise<Uint8Array> {
  if (attachment.dataBase64 !== undefined) {
    if (attachment.dataBase64.length > MAX_BASE64_CHARS) {
      throw new Error(
        m(msg("{name} exceeds the maximum attachment size."), { name: attachment.name }),
      );
    }
    const buffer = Buffer.from(attachment.dataBase64, "base64");
    if (buffer.byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      throw new Error(
        m(msg("{name} exceeds the maximum attachment size."), { name: attachment.name }),
      );
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  if (attachment.filePath !== undefined) {
    const buffer = await NodeFSP.readFile(attachment.filePath);
    if (buffer.byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      throw new Error(
        m(msg("{name} exceeds the maximum attachment size."), { name: attachment.name }),
      );
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  throw new Error(m(msg("Attachment {name} has no readable content."), { name: attachment.name }));
}

export async function materializeAttachmentsForHost(
  attachments: ReadonlyArray<QuickComposerAttachmentInput>,
): Promise<ReadonlyArray<QuickComposerAttachmentInput>> {
  if (attachments.length > QUICK_COMPOSER_MAX_ATTACHMENTS) {
    throw new Error(
      m(msg("Up to {count} attachments can be sent at once."), {
        count: String(QUICK_COMPOSER_MAX_ATTACHMENTS),
      }),
    );
  }
  const result: QuickComposerAttachmentInput[] = [];
  for (const attachment of attachments) {
    const bytes = await readAttachmentBytes(attachment);
    result.push({
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: bytes.byteLength,
      kind: attachment.kind,
      ...(attachment.source ? { source: attachment.source } : {}),
      dataBase64:
        attachment.dataBase64 !== undefined
          ? attachment.dataBase64
          : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
    });
  }
  return result;
}
