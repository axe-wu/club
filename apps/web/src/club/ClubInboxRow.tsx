import {
  clubAgentDmOwnerLabel,
  clubAgentDmPeer,
  resolveClubHubDmPeer,
} from "@t3tools/client-runtime/club-hub-outreach";
import type { HubLocalRoomSummary } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { ClubTime } from "../components/RelativeTime";
import { cn } from "../lib/utils";
import { ClubAvatar, ClubGroupAvatar } from "./ClubAvatar";

export function ClubHubRoomAvatar(props: {
  readonly room: HubLocalRoomSummary;
  readonly currentUserId: string | null;
  readonly title: string;
}) {
  const peer = resolveClubHubDmPeer(props.room, props.room.members, props.currentUserId);
  return peer || props.room.kind === "dm_human" || props.room.kind === "dm_agent" ? (
    <ClubAvatar
      avatarId={peer?.actorId ?? props.room.id}
      name={peer?.name ?? props.title}
      avatarUrl={peer?.avatarUrl}
      size={40}
    />
  ) : (
    <ClubGroupAvatar members={props.room.members} size={40} />
  );
}

export function ClubAgentDmOwnerTag({ room }: { readonly room: HubLocalRoomSummary }) {
  const resolveMessage = useMessages();
  if (room.kind !== "dm_agent") return null;
  const peer = clubAgentDmPeer(room, room.members);
  return (
    <span
      data-club-agent-dm-owner=""
      className="min-w-0 shrink truncate text-xs text-muted-foreground"
    >
      {clubAgentDmOwnerLabel(peer && "ownerName" in peer ? peer.ownerName : null, resolveMessage)}
    </span>
  );
}

/** 桌面端收件箱统一双行布局与未读角标（`bg-primary` + `99+`，遵循 `clubSkins.ts` 规范）。 */
export function ClubInboxRowContent(props: {
  readonly avatar: ReactNode;
  readonly avatarOverlay?: ReactNode;
  readonly titleLeading?: ReactNode;
  readonly title: ReactNode;
  readonly titleMeta?: ReactNode;
  readonly timestamp?: string | null | undefined;
  readonly trailingTop?: ReactNode;
  readonly preview?: ReactNode;
  readonly previewUnread?: boolean | undefined;
  readonly unreadCount?: number | undefined;
  readonly unreadMuted?: boolean | undefined;
  readonly trailingBottom?: ReactNode;
  readonly floatBottomWhenNoPreview?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const unreadCount = props.unreadCount ?? 0;
  const unreadMuted = props.unreadMuted ?? false;
  const hasPreview = Boolean(props.preview);
  const unreadLabel =
    unreadCount > 0
      ? unreadMuted
        ? gt("{count, plural, one {{count} unread (muted)} other {{count} unread (muted)}}", {
            count: unreadCount,
          })
        : gt("{count, plural, one {{count} unread} other {{count} unread}}", { count: unreadCount })
      : undefined;
  return (
    <span className={cn("club-inbox-row-content", props.className)}>
      <span className="relative flex w-fit shrink-0">
        {props.avatar}
        {props.avatarOverlay}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {props.titleLeading}
          <span className="min-w-0 truncate text-sm leading-5 font-medium text-foreground">
            {props.title}
          </span>
          {props.titleMeta}
          {props.trailingTop ??
            (props.timestamp ? (
              <span className="club-inbox-row-time">
                <ClubTime timestamp={props.timestamp} />
              </span>
            ) : null)}
        </span>
        {hasPreview || unreadCount > 0 || props.trailingBottom ? (
          <span
            className={cn(
              "flex h-4.5 min-w-0 items-center",
              !hasPreview &&
                props.floatBottomWhenNoPreview &&
                "absolute end-(--club-inbox-row-end-inset) bottom-0.5",
            )}
          >
            {hasPreview || !props.floatBottomWhenNoPreview ? (
              <span
                data-unread={hasPreview && props.previewUnread ? "" : undefined}
                className="club-inbox-row-preview min-w-0 flex-1 truncate"
              >
                {props.preview}
              </span>
            ) : null}
            {unreadCount > 0 ? (
              <span
                aria-label={unreadLabel}
                className={cn(
                  "ms-1.5",
                  unreadMuted
                    ? "size-2 shrink-0 rounded-full bg-muted-foreground/40"
                    : "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-2xs font-medium text-primary-foreground tabular-nums",
                )}
              >
                {unreadMuted ? null : unreadCount > 99 ? "99+" : unreadCount}
              </span>
            ) : null}
            {props.trailingBottom}
          </span>
        ) : null}
      </span>
    </span>
  );
}
