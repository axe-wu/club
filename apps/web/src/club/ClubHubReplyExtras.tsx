import {
  clubPullRequestStatus,
  selectClubHubReplyExtras,
  type ClubDeliverableStatusTone,
} from "@t3tools/client-runtime/club-deliverables";
import { clubHubReplyActivityLine } from "@t3tools/client-runtime/club-hub-attachments";
import {
  hubReplyRelayUrl,
  type EnvironmentId,
  type HubMessage,
  type HubReplyExtras,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, CircleIcon, FileTextIcon, LoaderIcon } from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { ProposedPlanCard } from "../components/chat/ProposedPlanCard";
import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import { readLocalApi } from "../localApi";
import { cn } from "../lib/utils";
import { formatBytes } from "../lib/formatBytes";
import { useClubHubState } from "./clubHubStore";

export function openClubExternalUrl(url: string) {
  const api = readLocalApi();
  if (api) {
    void api.shell.openExternal(url).catch(() => window.open(url, "_blank", "noopener,noreferrer"));
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function toneClass(tone: ClubDeliverableStatusTone) {
  switch (tone) {
    case "ok":
      return "club-tone-done";
    case "fail":
      return "text-destructive";
    case "warn":
      return "club-tone-working";
    default:
      return "text-muted-foreground";
  }
}

/**
 * Agent 回复里带的 PR 卡片与计划模式方案：它们只在 Owner 本机线程里，
 * 由 Bridge 随回复结构化带到 Hub，群成员（含非 Owner）都能看到、点开。
 */
export function ClubHubReplyExtras({
  body,
  environmentId,
}: {
  readonly body: HubMessage["body"];
  readonly environmentId: EnvironmentId | null;
}) {
  const resolveMessage = useMessages();
  const reply = selectClubHubReplyExtras(body);
  if (!reply) return null;
  const { extras, linked, hasActivity } = reply;
  return (
    <div data-club-hub-reply-extras="" className="mt-2 flex flex-col gap-2">
      {extras.files ? <ClubHubReplyFiles files={extras.files} /> : null}
      {linked.map((pr) => {
        const status = clubPullRequestStatus(pr, resolveMessage);
        return (
          <a
            key={`${pr.host}:${pr.repository}:${pr.number}`}
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            data-club-hub-reply-pr=""
            onClick={(event) => {
              event.preventDefault();
              openClubExternalUrl(pr.url);
            }}
            className="flex max-w-md min-w-0 items-center gap-2.5 rounded-xl border border-border/80 bg-card/70 px-3 py-2 text-left no-underline transition-colors hover:bg-secondary/60"
          >
            <PullRequestGlyph.pullRequest className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">
                #{pr.number} {pr.snapshot?.title ?? pr.repository}
              </span>
              <span className="block truncate text-2xs text-muted-foreground">
                {pr.snapshot
                  ? `${pr.repository} · ${pr.snapshot.headBranch} → ${pr.snapshot.baseBranch}`
                  : pr.repository}
              </span>
            </span>
            <span className={cn("shrink-0 text-xs", toneClass(status.tone))}>{status.text}</span>
          </a>
        );
      })}
      {extras.plan ? (
        environmentId ? (
          <ProposedPlanCard
            planMarkdown={extras.plan.markdown}
            environmentId={environmentId}
            cwd={undefined}
            workspaceRoot={undefined}
          />
        ) : (
          <div className="rounded-2xl border border-border/80 bg-card/70 p-4">
            <ChatMarkdown text={extras.plan.markdown} cwd={undefined} />
          </div>
        )
      ) : null}
      {hasActivity ? <ClubHubReplyActivity extras={extras} /> : null}
    </div>
  );
}

/** 回复里的产出文件：点开时才经 Hub 中继去 Owner 电脑取，过期后只剩文件名。 */
function ClubHubReplyFiles({ files }: { readonly files: NonNullable<HubReplyExtras["files"]> }) {
  const gt = useGT();
  const hubUrl = useClubHubState().url;
  const [openedAt] = useState(() => Date.now());
  return (
    <div className="flex flex-wrap gap-2">
      {files.map((file) => {
        const url = hubUrl ? hubReplyRelayUrl(hubUrl, file, openedAt) : null;
        const detail = !url
          ? gt("Expired")
          : file.sizeBytes === undefined
            ? null
            : formatBytes(file.sizeBytes);
        return (
          <button
            key={file.assetPath}
            type="button"
            data-club-hub-reply-file=""
            disabled={!url}
            onClick={() => {
              if (url) openClubExternalUrl(url);
            }}
            className="flex max-w-xs min-w-0 items-center gap-2 rounded-xl border border-border/80 bg-card/70 px-3 py-2 text-left transition-colors enabled:hover:bg-secondary/60 disabled:opacity-60"
          >
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">
                {file.name}
              </span>
              {detail ? (
                <span className="block truncate text-2xs text-muted-foreground">{detail}</span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** 本轮工作一行摘要；有任务清单或引用来源时可展开。只有计数与步骤文字，不含命令与改动内容。 */
function ClubHubReplyActivity({ extras }: { readonly extras: HubReplyExtras }) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [open, setOpen] = useState(false);
  const { progress, sources } = extras;
  const line = clubHubReplyActivityLine(extras, resolveMessage);
  const expandable = Boolean(progress || sources);
  return (
    <div data-club-hub-reply-activity="" className="max-w-md text-xs text-muted-foreground">
      <button
        type="button"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1 rounded-md py-0.5 text-left enabled:hover:text-foreground"
      >
        {expandable ? (
          <ChevronRightIcon
            className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
          />
        ) : null}
        <span className="truncate">{line}</span>
      </button>
      {open ? (
        <div className="mt-1.5 flex flex-col gap-2 border-l border-border/70 pl-3">
          {progress ? (
            <ol className="flex flex-col gap-1">
              {progress.steps.map((step) => (
                <li key={step.text} className="flex items-start gap-1.5">
                  {step.status === "completed" ? (
                    <CheckIcon className="mt-0.5 size-3 shrink-0 club-tone-done" />
                  ) : step.status === "running" ? (
                    <LoaderIcon className="mt-0.5 size-3 shrink-0 club-tone-working" />
                  ) : (
                    <CircleIcon className="mt-0.5 size-3 shrink-0" />
                  )}
                  <span className={cn(step.status === "completed" && "text-foreground/80")}>
                    {step.text}
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
          {sources ? (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground/80">{gt("Sources")}</span>
              {sources.map((source) => (
                <a
                  key={source.url}
                  href={source.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => {
                    event.preventDefault();
                    openClubExternalUrl(source.url);
                  }}
                  className="truncate text-primary hover:underline"
                >
                  {source.title ?? source.url}
                </a>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
