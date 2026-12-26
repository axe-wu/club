import {
  HUB_IMAGE_MAX_DIMENSION,
  HUB_IMAGE_THUMBNAIL_MAX_EDGE,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  type HubLocalMessage,
  type HubRoomAttachment,
  type HubSendAttachmentMessageInput,
  type HubSkillShareCard,
  hubReplyExtras,
  hubReplyRelayUrl,
  type HubReplyExtras,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { ImageDimensions } from "@t3tools/shared/imageDimensions";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export {
  createClubHubAttachmentFileCache,
  type ClubHubAttachmentFileCache,
} from "./clubHubAttachmentFileCache.ts";

export function matchesCommittedAttachmentUpload(
  message: HubLocalMessage,
  upload: { readonly message: HubLocalMessage; readonly clientMsgId: string },
): boolean {
  return (
    message.state === "committed" &&
    message.senderKind === "user" &&
    message.senderId === upload.message.senderId &&
    message.clientMsgId === upload.clientMsgId
  );
}

export function normalizeHubImageDimensions(
  width: number | undefined,
  height: number | undefined,
): ImageDimensions | null {
  if (typeof width !== "number" || typeof height !== "number") return null;
  const roundedWidth = Math.round(width);
  const roundedHeight = Math.round(height);
  if (
    !Number.isInteger(roundedWidth) ||
    !Number.isInteger(roundedHeight) ||
    roundedWidth < 1 ||
    roundedHeight < 1 ||
    roundedWidth > HUB_IMAGE_MAX_DIMENSION ||
    roundedHeight > HUB_IMAGE_MAX_DIMENSION
  ) {
    return null;
  }
  return { width: roundedWidth, height: roundedHeight };
}

export function hubThumbnailSize(size: ImageDimensions): ImageDimensions | null {
  const longest = Math.max(size.width, size.height);
  if (longest <= HUB_IMAGE_THUMBNAIL_MAX_EDGE) return null;
  const scale = HUB_IMAGE_THUMBNAIL_MAX_EDGE / longest;
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

export function isClubHubImageAttachment(
  attachment: Pick<HubRoomAttachment, "name" | "mimeType">,
): boolean {
  const mime = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml") return false;
  return mime.startsWith("image/") || imageMimeType(attachment) !== null;
}

export function isClubHubVideoAttachment(
  attachment: Pick<HubRoomAttachment, "name" | "mimeType">,
): boolean {
  return !isClubHubImageAttachment(attachment) && videoMimeType(attachment) !== null;
}

/** Splits a Hub message's attachments the way a thread message shows them: images, videos, files. */
export function partitionClubHubAttachments<T extends Pick<HubRoomAttachment, "name" | "mimeType">>(
  attachments: readonly T[],
): { readonly images: readonly T[]; readonly videos: readonly T[]; readonly files: readonly T[] } {
  const images: T[] = [];
  const videos: T[] = [];
  const files: T[] = [];
  for (const attachment of attachments) {
    if (isClubHubImageAttachment(attachment)) images.push(attachment);
    else if (isClubHubVideoAttachment(attachment)) videos.push(attachment);
    else files.push(attachment);
  }
  return { images, videos, files };
}

/**
 * Splits out the skill archive attachment associated with a Skill Share Card so
 * generic file attachment chips do not duplicate the card.
 */
export function splitClubHubSkillShareAttachment<T extends Pick<HubRoomAttachment, "name">>(
  attachments: readonly T[],
  skillShare: Pick<HubSkillShareCard, "archiveName"> | null,
): { readonly archive: T | null; readonly remaining: readonly T[] } {
  if (!skillShare) return { archive: null, remaining: attachments };
  const index = attachments.findIndex((item) => item.name === skillShare.archiveName);
  if (index < 0) return { archive: null, remaining: attachments };
  return {
    archive: attachments[index]!,
    remaining: attachments.filter((_, currentIndex) => currentIndex !== index),
  };
}

export function clubHubAttachmentForm({
  roomId: _,
  files,
  ...message
}: HubSendAttachmentMessageInput) {
  const form = new FormData();
  const metadata = files.map(({ name, mimeType, width, height }) => ({
    name,
    mimeType,
    width,
    height,
  }));
  form.set("message", JSON.stringify({ ...message, files: metadata }));
  for (const [index, { name, mimeType, data, thumbnail }] of files.entries()) {
    form.append("file", new Blob([new Uint8Array(data)], { type: mimeType }), name);
    if (thumbnail) {
      form.append(
        `thumbnail-${index}`,
        new Blob([new Uint8Array(thumbnail)], { type: "image/jpeg" }),
        "preview.jpg",
      );
    }
  }
  return form;
}

const HUB_MESSAGE_MAX_ATTACHMENT_MB = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
const HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB = Math.round(
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024),
);

/** Returns a `msg()` descriptor; the caller resolves it in the UI language. */
export function clubHubAttachmentLimitMessage(
  files: readonly { readonly sizeBytes: number }[],
): string | null {
  if (files.length > HUB_MESSAGE_MAX_ATTACHMENTS) {
    return msg("Up to {count} attachments per message", {
      count: String(HUB_MESSAGE_MAX_ATTACHMENTS),
    });
  }
  if (files.some(({ sizeBytes }) => sizeBytes === 0)) return msg("Can't send an empty file");
  if (files.some(({ sizeBytes }) => sizeBytes > HUB_MESSAGE_MAX_ATTACHMENT_BYTES)) {
    return msg("Each attachment can be up to {size} MB", {
      size: String(HUB_MESSAGE_MAX_ATTACHMENT_MB),
    });
  }
  if (
    files.reduce((total, { sizeBytes }) => total + sizeBytes, 0) >
    HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
  ) {
    return msg("Attachments in one message can total up to {size} MB", {
      size: String(HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_MB),
    });
  }
  return null;
}

export interface ClubHubLiveHtmlRender {
  readonly title: string;
  readonly url: string;
  /** The page's screenshot, shown instead when the Owner's computer can't serve it. */
  readonly screenshot: HubRoomAttachment | null;
}

/**
 * Splits an Agent reply's attachments into pages readers open live from the Owner's computer
 * and everything else. A page whose grant has expired stays a plain screenshot.
 */
export function splitClubHubLiveHtml(input: {
  readonly body: unknown;
  readonly attachments: ReadonlyArray<HubRoomAttachment>;
  readonly hubUrl: string | null;
  readonly now: number;
}): {
  readonly live: ReadonlyArray<ClubHubLiveHtmlRender>;
  readonly attachments: ReadonlyArray<HubRoomAttachment>;
} {
  const renders = hubReplyExtras(input.body).htmlRenders ?? [];
  const hubUrl = input.hubUrl;
  if (hubUrl === null || renders.length === 0) {
    return { live: [], attachments: input.attachments };
  }
  const taken = new Set<string>();
  const live = renders.flatMap((render) => {
    const url = hubReplyRelayUrl(hubUrl, render, input.now);
    if (url === null) return [];
    const screenshot =
      input.attachments.find(
        (attachment) => !taken.has(attachment.id) && attachment.name === render.screenshotName,
      ) ?? null;
    if (screenshot) taken.add(screenshot.id);
    return [{ title: render.title, url, screenshot }];
  });
  return { live, attachments: input.attachments.filter((item) => !taken.has(item.id)) };
}

/**
 * One line for an Agent reply's work: duration, counts and checklist progress. Only counts and
 * step totals, never commands or file contents. Empty when the reply carries none of them.
 */
export function clubHubReplyActivityLine(
  extras: Pick<HubReplyExtras, "summary" | "progress">,
  resolve: MFunctionType = mFallback,
): string {
  const { summary, progress } = extras;
  const parts: string[] = [];
  if (summary?.durationMs !== undefined) parts.push(formatDuration(summary.durationMs, resolve));
  if (summary?.filesChanged) {
    parts.push(resolve(msg("{count} files", { count: String(summary.filesChanged) })));
  }
  if (summary?.commands) {
    parts.push(resolve(msg("{count} commands", { count: String(summary.commands) })));
  }
  if (summary?.webSearches) {
    parts.push(resolve(msg("{count} searches", { count: String(summary.webSearches) })));
  }
  if (progress) {
    const done = progress.steps.filter((step) => step.status === "completed").length;
    parts.push(
      resolve(
        msg("Tasks {done}/{total}", { done: String(done), total: String(progress.steps.length) }),
      ),
    );
  }
  return parts.join(" · ");
}
