import { readHubSkillShareCard, type HubMessage, type HubRoomAttachment } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { isClubHubImageAttachment } from "./clubHubAttachments.ts";

/** Text of a Hub message body: a plain string, or the `text` field of a structured body. */
function clubHubMessageBodyText(body: HubMessage["body"]): string {
  if (typeof body === "string") return body;
  if (
    body !== null &&
    typeof body === "object" &&
    "text" in body &&
    typeof body.text === "string"
  ) {
    return body.text;
  }
  return "";
}

/** One-line conversation-list preview of a Hub message; attachment-only messages get short labels. */
export interface ClubHubPreviewLabels {
  readonly image: string;
  readonly attachment: (name: string) => string;
}

/** Labels in the language `resolve` speaks; the desktop main process builds its own. */
export function clubHubPreviewLabels(resolve: MFunctionType = mFallback): ClubHubPreviewLabels {
  return {
    image: resolve(msg("[Image]")),
    attachment: (name) => resolve(msg("[Attachment] {name}", { name })),
  };
}

export function clubHubMessagePreviewText(
  message: {
    readonly body: HubMessage["body"];
    readonly attachments?: ReadonlyArray<Pick<HubRoomAttachment, "name" | "mimeType">> | undefined;
  },
  labels: ClubHubPreviewLabels,
): string {
  const text = clubHubMessageBodyText(message.body).trim();
  if (text) return text;
  const skillShare = readHubSkillShareCard(message.body);
  if (skillShare) return `[Skill] ${skillShare.displayName ?? skillShare.skillName}`;
  // Videos keep their attachment label even though rooms now play them inline.
  const attachments = message.attachments ?? [];
  const nonImages = attachments.filter((attachment) => !isClubHubImageAttachment(attachment));
  return [
    ...(nonImages.length < attachments.length ? [labels.image] : []),
    ...nonImages.map(({ name }) => labels.attachment(name)),
  ].join(" ");
}
