import {
  clubMemberDirectoryScope,
  clubPublicRoomResults,
  deduplicateClubPublicRoomJoins,
} from "@t3tools/client-runtime/club-member-directory";
import type { HubRoom } from "@t3tools/contracts";
import { T, msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { m } from "../i18n/messages";
import { ClubAvatar, ClubGroupAvatar } from "./ClubAvatar";
import {
  joinClubHubRoom,
  listClubHubPublicRooms,
  readClubHubState,
  useClubHubRooms,
} from "./clubHubStore";

const joinPublicRoom = deduplicateClubPublicRoomJoins(joinClubHubRoom);

// The caller keys these results by account and query so a new search starts fresh.
export function ClubPublicRoomResults({
  scope,
  query,
  inbox,
  onOpen,
}: {
  scope: string;
  query: string;
  inbox?: {
    roomIds: ReadonlySet<string>;
    hasResults: boolean;
    searching: boolean;
  };
  onOpen: (room: HubRoom) => void;
}) {
  const gt = useGT();
  const joinedRooms = useClubHubRooms();
  const [directory, setDirectory] = useState<
    { rooms: readonly HubRoom[]; error?: never } | { error: string; rooms?: never } | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<{ roomId: string; message: string } | null>(null);
  const joining = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation after a join belongs to the results still on screen.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the public directory for the active account and search.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(
      () => {
        if (!isCurrentScope(scope)) return;
        void listClubHubPublicRooms({ q: query, limit: 24 }).then(
          (rooms) => {
            if (!cancelled && isCurrentScope(scope)) setDirectory({ rooms });
          },
          (reason: unknown) => {
            if (!cancelled && isCurrentScope(scope)) {
              setDirectory({
                error:
                  reason instanceof Error
                    ? reason.message
                    : m(msg("Couldn't search public groups")),
              });
            }
          },
        );
      },
      attempt === 0 ? 180 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [scope, query, attempt]);

  const open = async (room: HubRoom, joined: boolean) => {
    if (joining.current || !isCurrentScope(scope)) return;
    if (joined) {
      onOpen(room);
      return;
    }
    joining.current = true;
    setPendingId(room.id);
    setJoinError(null);
    const isCurrent = () => mounted.current && isCurrentScope(scope);
    try {
      const joinedRoom = await joinPublicRoom(scope, room.id);
      if (isCurrent()) onOpen(joinedRoom);
    } catch (reason) {
      if (isCurrent()) {
        setJoinError({
          roomId: room.id,
          message: reason instanceof Error ? reason.message : m(msg("Couldn't join the group")),
        });
      }
    } finally {
      joining.current = false;
      if (isCurrent()) setPendingId(null);
    }
  };

  const results = clubPublicRoomResults(directory?.rooms ?? [], joinedRooms, inbox?.roomIds);
  if (directory?.rooms && results.length === 0 && inbox?.hasResults) return null;

  return (
    <div className={inbox ? "space-y-1.5 px-2 py-2" : "space-y-1.5"}>
      {inbox && (results.length > 0 || directory?.error !== undefined) ? (
        <h3 className="px-2 text-xs font-medium text-muted-foreground">{gt("Public groups")}</h3>
      ) : null}
      {directory?.error !== undefined ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="min-w-0 flex-1 text-sm text-destructive">
            {directory.error}
          </p>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setDirectory(null);
              setAttempt((value) => value + 1);
            }}
          >
            {gt("Retry")}
          </Button>
        </div>
      ) : results.length === 0 ? (
        <p
          role="status"
          className={
            inbox
              ? "px-2 py-4 text-center text-xs text-sidebar-muted-foreground"
              : "text-sm text-muted-foreground"
          }
        >
          {directory === null || inbox?.searching ? (
            gt("Searching…")
          ) : inbox ? (
            gt("No matching results")
          ) : (
            <T>No matching public groups</T>
          )}
        </p>
      ) : (
        results.map(({ room, joinedRoom }) => {
          const title = room.name ?? gt("Untitled group");
          const error = joinError?.roomId === room.id ? joinError.message : null;
          return (
            <div key={room.id} className="rounded-lg bg-muted/50 px-2.5 py-2">
              <div className="flex min-w-0 items-center gap-2.5">
                {joinedRoom ? (
                  <ClubGroupAvatar members={joinedRoom.members} size={40} />
                ) : (
                  <ClubAvatar avatarId={room.id} name={title} size={40} shape="rounded" />
                )}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">{title}</span>
                  {room.description ? (
                    <span className="truncate text-xs text-muted-foreground">
                      {room.description}
                    </span>
                  ) : null}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pendingId !== null}
                  onClick={() => void open(room, joinedRoom !== undefined)}
                >
                  {pendingId === room.id
                    ? gt("Working…")
                    : error
                      ? gt("Retry")
                      : joinedRoom
                        ? gt("Open", { $context: "verb, opens a joined group" })
                        : gt("Join", { $context: "verb, joins a public group" })}
                </Button>
              </div>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}

function isCurrentScope(scope: string) {
  const { url, userId } = readClubHubState();
  return scope !== "" && clubMemberDirectoryScope(url, userId) === scope;
}
