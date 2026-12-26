import {
  bindLocalGroupHubRoom,
  filterLocalGroupMentionOptions,
  findOriginLocalGroupThread,
  isActiveLocalGroupClub,
  isLocalClubInboxClub,
  isLocalGroupMergedToHub,
  localGroupMergedHubRoomId,
  normalizeLocalGroupMemberIds,
  type LocalClubGroupBinding,
} from "@t3tools/client-runtime/club-local-group";
import { ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export {
  bindLocalGroupHubRoom,
  filterLocalGroupMentionOptions,
  findOriginLocalGroupThread,
  isActiveLocalGroupClub,
  isLocalClubInboxClub,
  isLocalGroupMergedToHub,
  localGroupMergedHubRoomId,
  normalizeLocalGroupMemberIds,
  type LocalClubGroupBinding,
};

const LOCAL_CLUB_GROUP_ID_PREFIX = "club-local-group:";

export function createLocalClubGroupThreadId(uuid: string): ThreadId {
  return ThreadId.make(`${LOCAL_CLUB_GROUP_ID_PREFIX}${uuid}`);
}

export function buildLocalGroupClub(
  selectedAgentIds: ReadonlyArray<string>,
): LocalClubGroupBinding | null {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const id of selectedAgentIds) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
  }
  const primary = cleaned[0];
  if (!primary) return null;
  return {
    kind: "group",
    agentId: primary,
    memberAgentIds: cleaned,
  };
}

export function addLocalGroupMember(
  club: LocalClubGroupBinding,
  agentId: string,
): LocalClubGroupBinding | null {
  if (isLocalGroupMergedToHub(club)) return null;
  const trimmed = agentId.trim();
  if (!trimmed) return null;
  const current = normalizeLocalGroupMemberIds(club.agentId, club.memberAgentIds);
  if (current.includes(trimmed)) return null;
  return {
    kind: "group",
    agentId: club.agentId,
    memberAgentIds: [...current, trimmed],
  };
}

/** 主 Agent 固定不可移除，仅允许移除其他成员。 */
export function removeLocalGroupMember(
  club: LocalClubGroupBinding,
  agentId: string,
): LocalClubGroupBinding | null {
  if (isLocalGroupMergedToHub(club)) return null;
  const trimmed = agentId.trim();
  if (!trimmed || trimmed === club.agentId) return null;
  const current = normalizeLocalGroupMemberIds(club.agentId, club.memberAgentIds);
  if (!current.includes(trimmed)) return null;
  return {
    kind: "group",
    agentId: club.agentId,
    memberAgentIds: current.filter((id) => id !== trimmed),
  };
}

export function buildDefaultLocalGroupName(
  names: ReadonlyArray<string>,
  resolve: MessageResolver = m,
): string {
  const cleaned = names.map((name) => name.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return cleaned[0]!;
  return cleaned
    .slice(0, 3)
    .join(resolve(msg(", ", { $context: "separator between member names" })));
}

export interface HubUpgradeMember {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
}

export function buildHubUpgradeMembers(
  localMemberAgentIds: ReadonlyArray<string>,
  extraMembers: ReadonlyArray<HubUpgradeMember>,
): HubUpgradeMember[] {
  const seen = new Set<string>();
  const result: HubUpgradeMember[] = [];
  const push = (member: HubUpgradeMember) => {
    const id = member.actorId.trim();
    if (!id) return;
    const key = `${member.actorKind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ actorKind: member.actorKind, actorId: id });
  };
  for (const agentId of localMemberAgentIds) {
    push({ actorKind: "agent", actorId: agentId });
  }
  for (const member of extraMembers) {
    push(member);
  }
  return result.toSorted(
    (a, b) => a.actorKind.localeCompare(b.actorKind) || a.actorId.localeCompare(b.actorId),
  );
}

export type LocalGroupHubTransitionOutcome =
  | { readonly kind: "bound"; readonly roomId: string }
  | {
      readonly kind: "bind-failed";
      readonly roomId: string;
      readonly bindError: string;
    }
  | { readonly kind: "create-failed"; readonly error: string };

/** 创建 Hub 群后向本地群回写 `hubRoomId`；重试时由 Hub 按原群编号补齐成员。 */
export async function executeLocalGroupToHubTransition(input: {
  readonly createHubRoom: () => Promise<{ readonly id: string }>;
  readonly bindLocalGroup: (
    roomId: string,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly formatCreateError: (reason: unknown) => string;
}): Promise<LocalGroupHubTransitionOutcome> {
  let roomId: string;
  try {
    roomId = (await input.createHubRoom()).id;
  } catch (reason) {
    return { kind: "create-failed", error: input.formatCreateError(reason) };
  }
  const bound = await input.bindLocalGroup(roomId);
  if (!bound.ok) {
    return {
      kind: "bind-failed",
      roomId,
      bindError: bound.error,
    };
  }
  return { kind: "bound", roomId };
}
