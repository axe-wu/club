import type { HubLocalRoomSummary } from "@t3tools/contracts";

export type ClubHubTaskRelation = "mine" | "assist";

/** 任务房 ownerUserId 即发起人；被指派或受邀协办的 Agent 归我、发起人是别人时为「协办」。 */
export function clubHubTaskRelation(
  room: Pick<
    HubLocalRoomSummary,
    "kind" | "ownerUserId" | "assigneeOwnerUserId" | "memberAgentOwnerUserIds"
  > &
    Partial<Pick<HubLocalRoomSummary, "assigneeAgentId" | "members">>,
  currentUserId: string | null,
  ownedAgentIds?: ReadonlySet<string> | undefined,
): ClubHubTaskRelation | null {
  if (room.kind !== "task" || currentUserId === null) return null;
  if (room.ownerUserId === currentUserId) return "mine";
  if (
    room.assigneeOwnerUserId === currentUserId ||
    room.memberAgentOwnerUserIds?.includes(currentUserId) === true ||
    (room.assigneeAgentId != null && ownedAgentIds?.has(room.assigneeAgentId) === true) ||
    (ownedAgentIds !== undefined &&
      room.members?.some(
        (member) => member.actorKind === "agent" && ownedAgentIds.has(member.actorId),
      ) === true)
  ) {
    return "assist";
  }
  return null;
}

export interface ClubHubTaskThreadLike {
  readonly id: string;
  readonly deletedAt?: string | null | undefined;
  readonly club?:
    | {
        readonly kind: string;
        readonly agentId?: string | undefined;
        readonly hubRoomId?: string | undefined;
      }
    | undefined;
}

export function extractClubHubTaskRoomId(
  thread: Pick<ClubHubTaskThreadLike, "id" | "club">,
): string | null {
  if (thread.club?.kind !== "task") return null;
  if (thread.club.hubRoomId) return thread.club.hubRoomId;
  if (!thread.id.startsWith("club-hub:")) return null;
  const agentId = thread.club.agentId;
  if (agentId && thread.id.endsWith(`:${agentId}`)) {
    const roomId = thread.id.slice("club-hub:".length, thread.id.length - agentId.length - 1);
    return roomId.length > 0 ? roomId : null;
  }
  const match = /^club-hub:([A-Za-z0-9_-]+):[A-Za-z0-9_-]+$/.exec(thread.id);
  return match?.[1] ?? null;
}
