import { useDraggable } from "@dnd-kit/core";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ClubAgent } from "@t3tools/contracts";
import { findSearchTokenRanges } from "@t3tools/shared/paletteSearch";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { memo, type MouseEvent as ReactMouseEvent } from "react";

import { HighlightedSearchText, ThreadSearchMatchExcerpt } from "../components/ThreadSearchMatch";
import type { SidebarProviderEntry } from "../components/sidebar/SidebarThreadRow";
import { ClubAvatar, ClubGroupAvatar, type ClubGroupAvatarMemberInput } from "./ClubAvatar";
import { ClubAgentDmOwnerTag, ClubHubRoomAvatar, ClubInboxRowContent } from "./ClubInboxRow";
import { ClubRuntimeIcon } from "./ClubRuntimeIcon";
import { formatClubInboxMessagePreview, type ClubInboxSearchResult } from "./clubSidebarMode";

const scrollHighlightedResultIntoView = (node: HTMLLIElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export const ClubInboxSearchResultRow = memo(function ClubInboxSearchResultRow(props: {
  entry: ClubInboxSearchResult<EnvironmentThreadShell>;
  currentUserId: string | null;
  agent: ClubAgent | undefined;
  groupMembers?: ReadonlyArray<ClubGroupAvatarMemberInput>;
  providerEntry: SidebarProviderEntry | undefined;
  isHighlighted: boolean;
  isRouteActive: boolean;
  resultId: string;
  searchQuery: string;
  searchMatchQuery: string | null;
  onHighlight: () => void;
  onSelect: () => void;
  onContextMenu?: ((event: ReactMouseEvent) => void) | undefined;
}) {
  const gt = useGT();
  const { entry } = props;
  const { listeners: dragListeners, setNodeRef: setDragNodeRef } = useDraggable({
    id: entry.key,
    disabled: entry.kind !== "thread",
  });

  const timestamp =
    entry.kind === "thread"
      ? entry.thread.source.latestVisibleMessage
        ? DateTime.formatIso(
            entry.thread.source.latestVisibleMessage.createdAt ??
              entry.thread.source.latestVisibleMessage.updatedAt,
          )
        : entry.thread.createdAt
      : entry.kind === "hubRoom"
        ? (entry.room.lastMessage?.createdAt ?? null)
        : null;

  const avatar =
    entry.kind === "hubRoom" ? (
      <ClubHubRoomAvatar
        room={entry.room}
        currentUserId={props.currentUserId}
        title={entry.title}
      />
    ) : entry.kind === "thread" &&
      entry.thread.club?.kind === "group" &&
      props.groupMembers &&
      props.groupMembers.length > 0 ? (
      <ClubGroupAvatar members={props.groupMembers} size={40} />
    ) : (
      <ClubAvatar
        avatarId={
          entry.kind === "agent"
            ? entry.agentId
            : entry.thread.club?.kind === "dm"
              ? entry.thread.club.agentId
              : entry.thread.id
        }
        name={props.agent?.name ?? entry.title}
        avatarUrl={props.agent?.avatarUrl}
        size={40}
      />
    );

  const renderHubPreview = (highlighted: boolean) =>
    entry.kind === "hubRoom" && entry.lastMessagePreview ? (
      <>
        {entry.room.kind === "group" && entry.room.lastMessage?.senderName
          ? gt("{name}: ", { name: entry.room.lastMessage.senderName })
          : ""}
        {highlighted ? (
          <HighlightedSearchText
            text={entry.lastMessagePreview}
            ranges={findSearchTokenRanges(entry.lastMessagePreview, props.searchQuery)}
          />
        ) : (
          entry.lastMessagePreview
        )}
      </>
    ) : null;
  const secondaryLine =
    entry.kind === "thread" && entry.searchMatch ? (
      <ThreadSearchMatchExcerpt
        match={{
          source: entry.searchMatch.source,
          snippet: entry.searchMatch.snippet,
          query: props.searchMatchQuery ?? props.searchQuery,
        }}
      />
    ) : entry.kind === "hubRoom" && entry.matchReason === "content" && entry.lastMessagePreview ? (
      renderHubPreview(true)
    ) : entry.matchReason === "member" && entry.matchedMembers.length > 0 ? (
      <HighlightedSearchText
        text={entry.matchedMembers.join("、")}
        ranges={findSearchTokenRanges(entry.matchedMembers.join("、"), props.searchQuery)}
      />
    ) : entry.kind === "thread" ? (
      formatClubInboxMessagePreview(entry.thread.source.latestVisibleMessage) || null
    ) : entry.kind === "hubRoom" ? (
      renderHubPreview(false)
    ) : entry.agent.setupStep && entry.agent.setupStep !== "done" ? (
      <T context="agent draft">Continue setup</T>
    ) : (
      entry.agent.description.trim() || null
    );

  return (
    <li
      ref={props.isHighlighted ? scrollHighlightedResultIntoView : undefined}
      role="presentation"
      className="club-inbox-row relative list-none"
    >
      <button
        ref={entry.kind === "thread" ? setDragNodeRef : undefined}
        id={props.resultId}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={props.isHighlighted}
        aria-current={props.isRouteActive ? "page" : undefined}
        aria-label={entry.title}
        data-club-inbox-search-row={entry.key}
        {...(entry.kind === "thread" ? dragListeners : {})}
        onMouseMove={props.onHighlight}
        onPointerDown={(event) => {
          if (entry.kind === "thread") dragListeners?.onPointerDown?.(event);
          event.preventDefault();
        }}
        onClick={props.onSelect}
        onContextMenu={props.onContextMenu}
        className="w-full cursor-pointer text-left outline-none"
      >
        <ClubInboxRowContent
          avatar={avatar}
          title={entry.title}
          titleMeta={
            <>
              {props.providerEntry ? <ClubRuntimeIcon {...props.providerEntry} /> : null}
              {entry.kind === "hubRoom" ? <ClubAgentDmOwnerTag room={entry.room} /> : null}
            </>
          }
          timestamp={timestamp}
          preview={secondaryLine}
        />
      </button>
    </li>
  );
});
