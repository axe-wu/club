import type { ClubAgent, OrchestrationV2ClubThread } from "@t3tools/contracts";
import type { ClubMentionOption } from "@t3tools/shared/clubComposerMentions";

export type LocalClubGroupBinding = Extract<OrchestrationV2ClubThread, { readonly kind: "group" }>;

/** 本地群已无感转为 Hub 群时绑定的 Hub 房间 ID；未绑定返回 null。 */
export function localGroupMergedHubRoomId(
  club: OrchestrationV2ClubThread | undefined,
): string | null {
  if (club?.kind !== "group") return null;
  const trimmed = club.hubRoomId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function isLocalGroupMergedToHub(club: OrchestrationV2ClubThread | undefined): boolean {
  return localGroupMergedHubRoomId(club) !== null;
}

/** 尚未转为 Hub 群的活动本地群。 */
export function isActiveLocalGroupClub(
  club: OrchestrationV2ClubThread | undefined,
): club is LocalClubGroupBinding {
  return club?.kind === "group" && !isLocalGroupMergedToHub(club);
}

/** 本地消息收件箱会话：本机自有 Agent 私聊，或尚未转为 Hub 群的本机多 Agent 群。 */
export function isLocalClubInboxClub(club: OrchestrationV2ClubThread | undefined): boolean {
  return club?.kind === "dm" || isActiveLocalGroupClub(club);
}

export function normalizeLocalGroupMemberIds(
  primaryAgentId: string,
  memberAgentIds: ReadonlyArray<string>,
): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  const push = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    normalized.push(trimmed);
  };
  push(primaryAgentId);
  for (const id of memberAgentIds) push(id);
  return normalized;
}

export interface LocalGroupAvatarMember {
  readonly actorKind: "agent";
  readonly actorId: string;
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

/** 将本地群成员解析为桌面与移动端共用的群头像拼图入参。 */
export function resolveLocalGroupAvatarMembers(
  club: OrchestrationV2ClubThread | undefined,
  clubAgents: Readonly<Record<string, Pick<ClubAgent, "name" | "avatarUrl">>> | undefined,
): LocalGroupAvatarMember[] | undefined {
  if (club?.kind !== "group") return undefined;
  return normalizeLocalGroupMemberIds(club.agentId, club.memberAgentIds).map((id) => ({
    actorKind: "agent",
    actorId: id,
    id,
    name: clubAgents?.[id]?.name ?? id,
    avatarUrl: clubAgents?.[id]?.avatarUrl ?? null,
  }));
}

/** 本地群 @ 候选仅限当前群成员（主 Agent 保留，其余成员需已配置模型）。 */
export function filterLocalGroupMentionOptions(
  clubAgents:
    | Readonly<Record<string, Pick<ClubAgent, "name" | "avatarUrl" | "modelSelection">>>
    | undefined,
  club: LocalClubGroupBinding,
): ReadonlyArray<ClubMentionOption> {
  if (!clubAgents) return [];
  const memberIds = normalizeLocalGroupMemberIds(club.agentId, club.memberAgentIds);
  const options: ClubMentionOption[] = [];
  for (const id of memberIds) {
    if (!Object.hasOwn(clubAgents, id)) continue;
    const agent = clubAgents[id]!;
    if (id !== club.agentId && agent.modelSelection == null) continue;
    options.push([id, { name: agent.name, avatarUrl: agent.avatarUrl }] as const);
  }
  return options;
}

/** 为本地群绑定已创建的 Hub 群 ID（幂等保留成员列表，仅允许单向绑定）。 */
export function bindLocalGroupHubRoom(
  club: LocalClubGroupBinding,
  hubRoomId: string,
): LocalClubGroupBinding {
  const trimmed = hubRoomId.trim();
  if (!trimmed) return club;
  return {
    kind: "group",
    agentId: club.agentId,
    memberAgentIds: club.memberAgentIds,
    hubRoomId: trimmed,
  };
}

/** 查找某个 Hub 群关联的拉人前本机群线程（供创建者顶部只读回看历史）。 */
export function findOriginLocalGroupThread<
  T extends {
    readonly deletedAt: string | null;
    readonly club?: OrchestrationV2ClubThread | undefined;
  },
>(threads: ReadonlyArray<T>, hubRoomId: string): T | null {
  const target = hubRoomId.trim();
  if (!target) return null;
  for (const thread of threads) {
    if (thread.deletedAt !== null) continue;
    if (localGroupMergedHubRoomId(thread.club) === target) {
      return thread;
    }
  }
  return null;
}
