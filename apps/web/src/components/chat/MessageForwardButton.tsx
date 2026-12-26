import type {
  ClubForwardMessageAttachmentRef,
  ClubForwardMessageEntry,
} from "@t3tools/client-runtime/club-forward";
import { ForwardIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { openClubForward } from "~/club/clubForwardStore";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function MessageForwardButton({
  messageId,
  senderName,
  text,
  createdAt,
  attachments,
  attachmentNames,
  sourceRoomId,
  sourceTitle,
  variant = "ghost",
}: {
  readonly messageId: string;
  readonly senderName: string;
  readonly text: string;
  readonly createdAt?: string | undefined;
  readonly attachments?: ReadonlyArray<ClubForwardMessageAttachmentRef> | undefined;
  readonly attachmentNames?: ReadonlyArray<string> | undefined;
  readonly sourceRoomId?: string | undefined;
  readonly sourceTitle?: string | undefined;
  readonly variant?: "ghost" | "ghost-muted";
}) {
  const gt = useGT();
  const trimmedText = text.trim();
  const hasAttachments = (attachments?.length ?? 0) > 0 || (attachmentNames?.length ?? 0) > 0;
  if (!trimmedText && !hasAttachments) return null;

  const entry: ClubForwardMessageEntry = {
    id: messageId,
    senderName: senderName.trim() || gt("Message"),
    text: trimmedText,
    ...(createdAt ? { createdAt } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(attachmentNames && attachmentNames.length > 0 ? { attachmentNames } : {}),
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={variant}
            aria-label={gt("Forward this message")}
            data-message-forward-button=""
            onClick={() =>
              openClubForward({
                kind: "messages",
                ...(sourceRoomId ? { sourceRoomId } : {}),
                ...(sourceTitle?.trim() ? { sourceTitle: sourceTitle.trim() } : {}),
                mode: "single",
                messages: [entry],
              })
            }
          />
        }
      >
        <ForwardIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        <T>Forward</T>
      </TooltipPopup>
    </Tooltip>
  );
}
