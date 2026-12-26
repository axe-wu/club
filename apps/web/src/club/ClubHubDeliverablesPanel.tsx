import {
  selectClubHubRoomDeliverables,
  type ClubHubDeliverableAttachmentItem,
} from "@t3tools/client-runtime/club-deliverables";
import type { HubReplyPullRequest, HubRoomAttachment, HubRoomSnapshot } from "@t3tools/contracts";
import { HTML_RENDER_MIN_HEIGHT } from "@t3tools/shared/htmlRender";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { HtmlRenderDocument } from "../components/files/BrowserDocumentFrame";
import { Button } from "../components/ui/button";
import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowAuthor,
  PullRequestRowBranches,
  PullRequestRowGlyph,
  PullRequestRowLines,
} from "../components/pullRequest/PullRequestListRow";
import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import {
  PullRequestDiffStat,
  PullRequestReviewDecisionGlyph,
  pullRequestChecksStatePresentation,
} from "../components/pullRequest/pullRequestPresentation";
import { useOpenChangeRequestLink } from "../lib/openPullRequestLink";
import { cn } from "../lib/utils";
import { ClubDeliverablesOverview, ClubDeliverablesSubViewHeader } from "./ClubDeliverablesPanel";
import { useClubHubState } from "./clubHubStore";
import { openClubExternalUrl } from "./ClubHubReplyExtras";
import { RoomAttachmentPreviewDialog } from "./ClubRoomAttachments";

function HubPullRequestRow({
  pr,
  onOpen,
}: {
  readonly pr: HubReplyPullRequest;
  readonly onOpen: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const snapshot = pr.snapshot;
  const open = snapshot === null || snapshot.state === "open";
  const checksPresentation =
    open && snapshot?.checksState
      ? pullRequestChecksStatePresentation(snapshot.checksState, resolve)
      : null;

  return (
    <div className={cn(PULL_REQUEST_ROW_CLASS, "hover:bg-accent/60")}>
      {snapshot === null ? (
        <PullRequestGlyph.pullRequest
          aria-label={gt("Waiting for host state")}
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : (
        <PullRequestRowGlyph
          state={snapshot.state}
          isDraft={snapshot.isDraft}
          mergeability={snapshot.mergeability}
          baseBranch={snapshot.baseBranch}
        />
      )}
      <a
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => onOpen(event, pr.url)}
        className="flex min-w-0 flex-1"
      >
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>#{pr.number}</span>}
          title={snapshot?.title ?? pr.repository}
          signals={
            open ? (
              <>
                {checksPresentation ? (
                  <checksPresentation.Icon
                    role="img"
                    aria-label={checksPresentation.label}
                    className={cn("size-3.5 shrink-0", checksPresentation.toneClassName)}
                  />
                ) : null}
                {snapshot?.reviewDecision ? (
                  <PullRequestReviewDecisionGlyph decision={snapshot.reviewDecision} />
                ) : null}
              </>
            ) : null
          }
          status={
            (snapshot?.additions ?? 0) + (snapshot?.deletions ?? 0) > 0 ? (
              <PullRequestDiffStat
                additions={snapshot?.additions ?? 0}
                deletions={snapshot?.deletions ?? 0}
                className="font-mono"
              />
            ) : null
          }
          meta={
            <>
              {snapshot?.author ? (
                <PullRequestRowAuthor
                  actor={snapshot.author}
                  className="shrink-0"
                  labelClassName="max-w-28"
                />
              ) : null}
              <span className="truncate font-mono">{pr.repository}</span>
              {snapshot ? (
                <PullRequestRowBranches head={snapshot.headBranch} base={snapshot.baseBranch} />
              ) : null}
            </>
          }
          updatedAt={snapshot?.updatedAt}
        />
      </a>
    </div>
  );
}

/**
 * Hub 群任务房的交付物页：与私聊任务同一套总览（统计 + 原生样式 PR 列表 + 附件列表 + 缺失项），
 * 非 Owner 也能看；若本机已连接对应仓库则优先在应用内打开原生 PR 详情，否则外链打开。
 */
const DELIVERABLE_HTML_LOAD_TIMEOUT_MS = 8_000;

export function ClubHubDeliverablesPanel({
  roomId,
  snapshot,
}: {
  readonly roomId: string;
  readonly snapshot: Pick<HubRoomSnapshot, "room" | "messages">;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const hubState = useClubHubState();
  const openChangeRequestLink = useOpenChangeRequestLink();
  const [openedAt] = useState(() => Date.now());
  const [plan, setPlan] = useState<{ title: string; markdown: string } | null>(null);
  const [htmlPreview, setHtmlPreview] = useState<{
    readonly title: string;
    readonly url: string;
    readonly screenshot: HubRoomAttachment | null;
  } | null>(null);
  const [htmlState, setHtmlState] = useState<"loading" | "live" | "failed">("loading");
  const [htmlHeight, setHtmlHeight] = useState(520);
  const [attachment, setAttachment] = useState<HubRoomAttachment | null>(null);
  const messages = snapshot.messages;
  const taskStatus = snapshot.room.taskStatus;
  const view = selectClubHubRoomDeliverables(
    { messages, taskStatus, hubUrl: hubState.url, now: openedAt },
    resolveMessage,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- falls back to screenshot or notice if the Owner's host is unreachable
  useEffect(() => {
    if (!htmlPreview || htmlState !== "loading") return;
    const timer = setTimeout(() => {
      if (htmlPreview.screenshot) {
        const shot = htmlPreview.screenshot;
        setHtmlPreview(null);
        setAttachment(shot);
        return;
      }
      setHtmlState("failed");
    }, DELIVERABLE_HTML_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [htmlPreview, htmlState]);

  if (plan) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader title={plan.title} onBack={() => setPlan(null)} />
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ChatMarkdown text={plan.markdown} cwd={undefined} />
        </div>
      </div>
    );
  }

  if (htmlPreview) {
    return (
      <div data-club-hub-deliverable-html="" className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader
          title={htmlPreview.title}
          onBack={() => setHtmlPreview(null)}
          actions={
            <div className="flex items-center gap-1.5">
              {htmlPreview.screenshot ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    const shot = htmlPreview.screenshot;
                    setHtmlPreview(null);
                    if (shot) setAttachment(shot);
                  }}
                >
                  <T>View snapshot</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                onClick={() => openClubExternalUrl(htmlPreview.url)}
              >
                <ExternalLinkIcon className="size-3" />
                {gt("Open in browser")}
              </Button>
            </div>
          }
        />
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {htmlState === "failed" ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              <T>Page unavailable</T>
            </p>
          ) : (
            <div
              className="mx-auto w-full max-w-4xl overflow-hidden rounded-xl border border-border/70 bg-background"
              style={{ height: htmlHeight }}
            >
              <HtmlRenderDocument
                src={htmlPreview.url}
                title={htmlPreview.title}
                className="block size-full"
                containScroll
                onContentHeight={(next) => {
                  setHtmlState("live");
                  setHtmlHeight(Math.max(HTML_RENDER_MIN_HEIGHT, Math.min(1200, next)));
                }}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  const openPullRequest = (event: MouseEvent<HTMLElement>, url: string) => {
    if (openChangeRequestLink(event, url)) return;
    event.preventDefault();
    openClubExternalUrl(url);
  };

  const openAttachment = (item: ClubHubDeliverableAttachmentItem) => {
    switch (item.kind) {
      case "plan":
        setPlan({ title: item.title, markdown: item.markdown });
        return;
      case "html":
        if (item.url) {
          setHtmlHeight(520);
          setHtmlState("loading");
          setHtmlPreview({ title: item.title, url: item.url, screenshot: item.screenshot });
        } else if (item.screenshot) {
          setAttachment(item.screenshot);
        }
        return;
      case "attachment":
        setAttachment(item.attachment);
        return;
    }
  };

  return (
    <>
      <ClubDeliverablesOverview
        prStats={view.prStats}
        tokenStats={null}
        pullRequestCount={view.pullRequests.length}
        pullRequestsSection={
          view.pullRequests.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-border/70 bg-card/50 p-1.5">
              {view.pullRequests.map((pr) => (
                <HubPullRequestRow
                  key={`${pr.host}:${pr.repository}:${pr.number}`}
                  pr={pr}
                  onOpen={openPullRequest}
                />
              ))}
            </div>
          ) : null
        }
        attachments={view.attachments}
        remainingIssues={view.remainingIssues}
        empty={view.empty}
        emptyMessage={view.emptyMessage}
        onAction={(_id, action) => openClubExternalUrl(action.url)}
        onOpenAttachment={openAttachment}
      />
      {attachment ? (
        <RoomAttachmentPreviewDialog
          roomId={roomId}
          attachment={attachment}
          onClose={() => setAttachment(null)}
        />
      ) : null}
    </>
  );
}
