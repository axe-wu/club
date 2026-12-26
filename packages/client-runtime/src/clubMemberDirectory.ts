import type {
  HubAgent,
  HubAgentSearchInput,
  HubLocalRoomSummary,
  HubRoom,
  HubSearchInput,
  HubUser,
} from "@t3tools/contracts";

import { clubMemberIdentifier } from "./clubMemberIdentifier.ts";

export const DIRECTORY_PAGE_SIZE = 50;
const RECENT_CONTACT_LIMIT = 8;

/** A new account or Hub owns a fresh picker, including its query and selected members. */
export function clubMemberDirectoryScope(hubUrl: string | null | undefined, userId: string | null) {
  return userId ? JSON.stringify([hubUrl?.replace(/\/+$/u, "") ?? "", userId]) : "";
}

/** Prefer locally synced membership and metadata when directory results overlap with the inbox. */
export function clubPublicRoomResults(
  directory: readonly HubRoom[],
  joinedRooms: readonly HubLocalRoomSummary[],
  shownRoomIds?: ReadonlySet<string>,
) {
  const joinedById = new Map(joinedRooms.map((room) => [room.id, room]));
  const included = new Set(shownRoomIds);
  const joined: { room: HubRoom; joinedRoom: HubLocalRoomSummary }[] = [];
  const unjoined: { room: HubRoom; joinedRoom: undefined }[] = [];
  for (const room of directory) {
    if (included.has(room.id)) continue;
    included.add(room.id);
    const joinedRoom = joinedById.get(room.id);
    if (joinedRoom) joined.push({ room: joinedRoom, joinedRoom });
    else unjoined.push({ room, joinedRoom: undefined });
  }
  return [...joined, ...unjoined];
}

/** Share an in-flight join across directory entry points in the same account. */
export function deduplicateClubPublicRoomJoins(join: (roomId: string) => Promise<HubRoom>) {
  const inFlight = new Map<string, Promise<HubRoom>>();
  return (scope: string, roomId: string) => {
    const key = JSON.stringify([scope, roomId]);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = join(roomId).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    return pending;
  };
}

export interface ClubGroupCandidate {
  readonly id: string;
  readonly name: string;
  readonly kind: "person" | "agent";
  readonly identifier: string;
  readonly detail?: string;
  readonly avatarUrl?: string;
}

/**
 * 从本地已同步的会话中按活跃顺序提取最近联系成员：
 * 优先取 1:1 私聊对象，再用群成员补齐，避免单个活跃大群占满常用位。
 */
export function collectRecentMembers(
  rooms: readonly HubLocalRoomSummary[],
  currentUserId: string | null,
  people: readonly ClubGroupCandidate[],
  limit = RECENT_CONTACT_LIMIT,
): ClubGroupCandidate[] {
  const directoryById = new Map(people.map((item) => [item.id, item]));
  const recent: ClubGroupCandidate[] = [];
  const seen = new Set<string>();
  const orderedRooms = [
    ...rooms.filter((room) => room.kind === "dm_human"),
    ...rooms.filter((room) => room.kind !== "dm_human"),
  ];
  for (const room of orderedRooms) {
    for (const member of room.members) {
      if (
        member.actorKind !== "user" ||
        member.actorId === currentUserId ||
        seen.has(member.actorId)
      ) {
        continue;
      }
      const fromDirectory = directoryById.get(member.actorId);
      const name = fromDirectory?.name ?? member.name?.trim();
      if (!name) continue;
      seen.add(member.actorId);
      recent.push(
        fromDirectory ?? {
          id: member.actorId,
          name,
          kind: "person",
          identifier: "",
          ...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
        },
      );
      if (recent.length >= limit) return recent;
    }
  }
  return recent;
}

export function candidateKey(candidate: ClubGroupCandidate): string {
  return `${candidate.kind}:${candidate.id}`;
}

export function withoutRecentMembers(
  people: readonly ClubGroupCandidate[],
  recent: readonly ClubGroupCandidate[],
): readonly ClubGroupCandidate[] {
  if (recent.length === 0) return people;
  const ids = new Set(recent.map(({ id }) => id));
  return people.filter(({ id }) => !ids.has(id));
}

export function setMemberSelected(
  selected: readonly ClubGroupCandidate[],
  candidate: ClubGroupCandidate,
  checked?: boolean,
): ClubGroupCandidate[] | null {
  const key = candidateKey(candidate);
  const alreadySelected = selected.some((item) => candidateKey(item) === key);
  if (checked ?? !alreadySelected) return alreadySelected ? null : [...selected, candidate];
  return selected.filter((item) => candidateKey(item) !== key);
}

type SearchUsers = (input: HubSearchInput) => Promise<readonly HubUser[]>;
type SearchAgents = (input: HubAgentSearchInput) => Promise<readonly HubAgent[]>;

export async function searchClubMemberDirectory(
  search: SearchUsers,
  q: string,
  selfUserId: string | null,
) {
  // Leave room for the current user and a row to detect truncation.
  const users = await search({ q, limit: DIRECTORY_PAGE_SIZE + 2 });
  const people = users.filter((user) => user.id !== selfUserId);
  return {
    items: people.slice(0, DIRECTORY_PAGE_SIZE).map((user): ClubGroupCandidate => ({
      id: user.id,
      name: user.name,
      kind: "person",
      identifier: clubMemberIdentifier(user)?.value ?? "",
      ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    })),
    hasMore: people.length > DIRECTORY_PAGE_SIZE,
  };
}

export function searchClubGroupMemberDirectory(input: {
  searchUsers: SearchUsers;
  searchAgents: SearchAgents;
  query: string;
  selfUserId: string | null;
  formatError: (reason: unknown, kind: ClubGroupCandidate["kind"]) => string;
  publish: (result: {
    people: readonly ClubGroupCandidate[];
    agents: readonly ClubGroupCandidate[];
    hasMorePeople: boolean;
    hasMoreAgents: boolean;
    error: string;
  }) => void;
}): () => void {
  let cancelled = false;
  void Promise.allSettled([
    searchClubMemberDirectory(input.searchUsers, input.query, input.selfUserId),
    input.searchAgents({ q: input.query, limit: DIRECTORY_PAGE_SIZE + 1, owner: "me" }),
  ]).then(([users, agents]) => {
    if (cancelled) return;
    const ownAgents =
      agents.status === "fulfilled"
        ? agents.value.filter((agent) => agent.ownerUserId === input.selfUserId)
        : [];
    const errors: string[] = [];
    if (users.status === "rejected") errors.push(input.formatError(users.reason, "person"));
    if (agents.status === "rejected") {
      const message = input.formatError(agents.reason, "agent");
      if (!errors.includes(message)) errors.push(message);
    }
    input.publish({
      people: users.status === "fulfilled" ? users.value.items : [],
      agents: ownAgents.slice(0, DIRECTORY_PAGE_SIZE).map((agent) => ({
        id: agent.id,
        name: agent.name,
        kind: "agent",
        identifier: agent.id,
        ...(agent.description ? { detail: agent.description } : {}),
        ...(agent.avatarUrl ? { avatarUrl: agent.avatarUrl } : {}),
      })),
      hasMorePeople: users.status === "fulfilled" && users.value.hasMore,
      hasMoreAgents: ownAgents.length > DIRECTORY_PAGE_SIZE,
      error: errors.join("；"),
    });
  });
  return () => {
    cancelled = true;
  };
}
