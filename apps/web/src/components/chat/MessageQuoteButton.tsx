import type {
  EnvironmentId,
  MessageId,
  ResponseContextRecord,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { use } from "react";
import { captureAssistantMessageOpening } from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { TimelineRowCtx } from "./timelineRowContext";

export function MessageQuoteButton({
  messageId,
  itemId,
  text,
  authorRole,
  authorName,
  subagents,
  variant = "ghost",
}: {
  readonly messageId: MessageId;
  readonly itemId: TurnItemId | undefined;
  readonly text: string;
  readonly authorRole: ResponseContextRecord["authorRole"];
  readonly authorName?: string | undefined;
  readonly subagents?: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly environmentId?: EnvironmentId;
  }>;
  readonly variant?: "ghost" | "ghost-muted";
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const { threadRef, onReplyToResponse } = ctx;
  if (!threadRef || !onReplyToResponse || !itemId || !text.trim()) return null;

  const quote = () => {
    // The action row can sit below trailing tool rows, so the message may be virtualized away.
    const source = [
      ...document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
    ].find(
      (element) =>
        element.dataset.assistantCitationSource === messageId &&
        element.dataset.assistantCitationThread === threadRef.threadId &&
        element.dataset.assistantCitationEnvironment === threadRef.environmentId,
    );
    const opening = captureAssistantMessageOpening(source ?? null, text);
    if (!opening) return;
    onReplyToResponse(
      responseContextRecord({
        citation: { version: 1, ...threadRef, messageId, ...opening },
        itemId,
        authorRole,
        authorName,
        subagents,
      }),
    );
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={variant}
            onClick={quote}
            aria-label={gt("Quote this message")}
          />
        }
      >
        <QuoteIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        <T>Quote</T>
      </TooltipPopup>
    </Tooltip>
  );
}
