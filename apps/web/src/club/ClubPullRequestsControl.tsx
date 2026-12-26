import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestRef,
  ScopedThreadRef,
  ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { useState, type MouseEvent } from "react";

import {
  ThreadPullRequestBadgeControl,
  useThreadDisplayedPullRequest,
} from "../components/ThreadStatusIndicators";
import { ThreadPullRequestsPanel } from "../components/pullRequest/ThreadPullRequestsPanel";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { useOpenLink } from "../browser/useOpenLink";
import { useClientSettings } from "../hooks/useSettings";
import { useOpenChangeRequestLink } from "../lib/openPullRequestLink";
import { useClubWorkspaceLayout, type ClubActivePullRequest } from "./ClubWorkspaceLayout";
import { useClubTaskShell } from "./useClubArchivedTasks";

function clubPullRequestTargetFromLink(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">;
  readonly threadRef?: ScopedThreadRef | null | undefined;
}): ClubActivePullRequest {
  return {
    environmentId: input.environmentId,
    reference: {
      projectId: input.projectId,
      ...(input.link.host ? { host: input.link.host } : {}),
      repository: input.link.repository,
      number: input.link.number,
    },
    ...(input.threadRef === undefined ? {} : { threadRef: input.threadRef }),
  };
}

/**
 * 会话 / 任务顶栏的 PR 状态标签：
 * - 单 PR 时点击直接打开 Club 内置 PullRequestDetailPanel（⌘/Ctrl 点击或关闭应用内打开时走外部浏览器）；
 * - 多 PR / 堆栈时点击展开关联 PR 列表弹层，点选任意 PR 进入详情。
 */
export function ClubThreadPullRequestsButton({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const threadRef = scopeThreadRef(environmentId, threadId);
  const layout = useClubWorkspaceLayout();
  const thread = useClubTaskShell(threadRef);
  const openInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const openLink = useOpenLink(threadRef);
  const [listOpen, setListOpen] = useState(false);

  const badgeModel = useThreadDisplayedPullRequest(environmentId, thread);

  const openPrInClub = (
    reference: PullRequestRef,
    targetEnvironmentId: EnvironmentId = environmentId,
  ) => {
    setListOpen(false);
    layout?.openPullRequest({
      environmentId: targetEnvironmentId,
      reference,
      threadRef,
    });
  };

  const openChangeRequest = useOpenChangeRequestLink(threadRef, undefined, openPrInClub);

  const visiblePullRequests = visibleThreadPullRequests(thread?.pullRequests ?? []);
  const primaryLink = visiblePullRequests[0] ?? null;

  if (
    !layout ||
    !thread ||
    (badgeModel.badge === null && badgeModel.number === undefined && badgeModel.url === undefined)
  ) {
    return null;
  }

  const handleOpenPullRequest = (event: MouseEvent<HTMLElement>, clickedUrl?: string) => {
    if (event.button > 1) return;
    const url = clickedUrl ?? badgeModel.url ?? primaryLink?.url;
    const modifiedClick = event.metaKey || event.ctrlKey || event.button === 1;
    if (modifiedClick || !openInApp) {
      if (!url) return;
      const isAnchor =
        event.currentTarget instanceof HTMLAnchorElement && event.currentTarget.href.length > 0;
      if (modifiedClick && isAnchor) return;
      event.preventDefault();
      event.stopPropagation();
      void openLink(url, { event, threadRef });
      return;
    }

    if (url && openChangeRequest(event, url, threadRef)) {
      return;
    }

    const fallbackLink = primaryLink ?? thread.linkedPullRequest ?? thread.branchPullRequest;
    if (fallbackLink) {
      event.preventDefault();
      event.stopPropagation();
      layout.openPullRequest(
        clubPullRequestTargetFromLink({
          environmentId,
          projectId: thread.projectId,
          link: {
            host: "host" in fallbackLink ? fallbackLink.host : "",
            repository: fallbackLink.repository,
            number: fallbackLink.number,
          },
          threadRef,
        }),
      );
      return;
    }

    if (url) {
      event.preventDefault();
      event.stopPropagation();
      void openLink(url, { event, threadRef });
    }
  };

  const opensList =
    badgeModel.badge !== null && (badgeModel.badge.kind === "stack" || badgeModel.badge.others > 0);

  const control = (
    <span className="inline-flex shrink-0 [-webkit-app-region:no-drag]">
      <ThreadPullRequestBadgeControl
        render={<Button size="sm-pill" variant="ghost-muted" data-club-thread-pr="" />}
        badge={badgeModel.badge}
        pullRequests={thread.pullRequests}
        number={badgeModel.number}
        url={badgeModel.url}
        status={badgeModel.status}
        onOpenList={() => setListOpen((current) => !current)}
        onOpenPullRequest={handleOpenPullRequest}
      />
    </span>
  );

  if (!opensList) {
    return control;
  }

  return (
    <Popover open={listOpen} onOpenChange={setListOpen}>
      <PopoverTrigger render={<span className="inline-flex [-webkit-app-region:no-drag]" />}>
        {control}
      </PopoverTrigger>
      <PopoverPopup align="end" side="bottom" width="sm" className="w-96">
        <div className="max-h-96 overflow-y-auto">
          <ThreadPullRequestsPanel threadRef={threadRef} onOpenPullRequest={openPrInClub} />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
