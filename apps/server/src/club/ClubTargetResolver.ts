import type {
  ClubAgent,
  HubAgent,
  HubRoomDirectoryMember,
  HubRoomWithMembers,
  HubUser,
} from "@t3tools/contracts";

import {
  type ClubSuggestionMatchReason,
  normalizeClubTargetText,
  prepareClubQuery,
  scoreClubCandidatePrepared,
} from "./clubPinyin.ts";

const ZH_NAME_COLLATOR = new Intl.Collator("zh-Hans-CN");

export interface GroupCandidate {
  readonly id: string;
  readonly name: string;
  readonly matchReason?: ClubSuggestionMatchReason;
}

export interface MentionCandidate {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly account?: string;
  readonly matchReason?: ClubSuggestionMatchReason;
}

export interface PersonCandidate {
  readonly id: string;
  readonly name: string;
  readonly account: string;
  readonly matchReason?: ClubSuggestionMatchReason;
}

export type GroupResolveResult =
  | { readonly ok: true; readonly room: HubRoomWithMembers }
  | {
      readonly ok: false;
      readonly reason: "group_not_found" | "group_ambiguous";
      readonly candidates: ReadonlyArray<GroupCandidate>;
      readonly suggestions: ReadonlyArray<GroupCandidate>;
    };

export type MentionResolveResult =
  | {
      readonly ok: true;
      readonly member: HubRoomDirectoryMember & {
        readonly actor: NonNullable<HubRoomDirectoryMember["actor"]>;
      };
    }
  | {
      readonly ok: false;
      readonly reason: "mention_not_found" | "mention_ambiguous";
      readonly query: string;
      readonly candidates: ReadonlyArray<MentionCandidate>;
      readonly suggestions: ReadonlyArray<MentionCandidate>;
    };

export type PersonResolveResult =
  | { readonly ok: true; readonly user: HubUser }
  | {
      readonly ok: false;
      readonly reason: "person_not_found" | "person_ambiguous";
      readonly candidates: ReadonlyArray<PersonCandidate>;
      readonly suggestions: ReadonlyArray<PersonCandidate>;
    };

const MAX_SUGGESTIONS = 5;

function toGroupCandidate(
  room: HubRoomWithMembers,
  matchReason?: ClubSuggestionMatchReason,
): GroupCandidate {
  return {
    id: room.id,
    name: room.name ?? room.id,
    ...(matchReason === undefined ? {} : { matchReason }),
  };
}

function toMentionCandidate(
  member: HubRoomDirectoryMember & { readonly actor: NonNullable<HubRoomDirectoryMember["actor"]> },
  matchReason?: ClubSuggestionMatchReason,
): MentionCandidate {
  return {
    actorKind: member.actorKind,
    actorId: member.actorId,
    name: member.actor.name,
    ...("account" in member.actor && member.actor.account ? { account: member.actor.account } : {}),
    ...(matchReason === undefined ? {} : { matchReason }),
  };
}

function toPersonCandidate(
  user: HubUser,
  matchReason?: ClubSuggestionMatchReason,
): PersonCandidate {
  return {
    id: user.id,
    name: user.name,
    account: user.account,
    ...(matchReason === undefined ? {} : { matchReason }),
  };
}

/**
 * 已加入群匹配：精确（忽略大小写/空格）→ 子串包含；
 * 仅唯一命中（count === 1）时直发，其余一律拒绝并返回候选/拼音相似建议。
 */
export function resolveJoinedGroupTarget(
  query: string,
  rooms: ReadonlyArray<HubRoomWithMembers>,
  allowSubstring = true,
): GroupResolveResult {
  const preparedQuery = prepareClubQuery(query);
  const normQuery = preparedQuery.normQuery;
  const namedRooms = rooms.filter((room) => room.kind === "group" && Boolean(room.name?.trim()));
  if (normQuery.length === 0) {
    const listed = namedRooms.slice(0, 10).map((room) => toGroupCandidate(room));
    return { ok: false, reason: "group_not_found", candidates: listed, suggestions: [] };
  }

  const normalizedNames = namedRooms.map((room) => normalizeClubTargetText(room.name!));
  const exact: HubRoomWithMembers[] = [];
  for (let i = 0; i < namedRooms.length; i++) {
    if (normalizedNames[i] === normQuery) exact.push(namedRooms[i]!);
  }
  if (exact.length === 1) return { ok: true, room: exact[0]! };
  if (exact.length > 1) {
    const candidates = exact.map((room) => toGroupCandidate(room));
    return { ok: false, reason: "group_ambiguous", candidates, suggestions: candidates };
  }

  const substring: HubRoomWithMembers[] = [];
  for (let i = 0; i < namedRooms.length; i++) {
    if (normalizedNames[i]!.includes(normQuery)) substring.push(namedRooms[i]!);
  }
  if (substring.length === 1 && allowSubstring) return { ok: true, room: substring[0]! };
  if (substring.length > 1) {
    const candidates = substring.map((room) => toGroupCandidate(room, "substring"));
    return { ok: false, reason: "group_ambiguous", candidates, suggestions: candidates };
  }

  const scored = namedRooms
    .map((room, index) => {
      const scoredRoom = scoreClubCandidatePrepared(preparedQuery, room.name!, [
        room.description ?? undefined,
      ]);
      return scoredRoom ? { room, index, ...scoredRoom } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ room, matchReason }) => toGroupCandidate(room, matchReason));

  return {
    ok: false,
    reason: "group_not_found",
    candidates: namedRooms.slice(0, 10).map((room) => toGroupCandidate(room)),
    suggestions: scored,
  };
}

/**
 * 群内 @ 成员匹配：精确 → 子串包含（如「乐迪」唯一命中「Claude-乐迪」）；
 * 仅群内唯一命中时直发，错别字或重名一律拒绝并返回拼音同音优先的建议。
 */
export function resolveGroupMentionTarget(
  rawName: string,
  members: ReadonlyArray<HubRoomDirectoryMember>,
): MentionResolveResult {
  const cleaned = rawName
    .trim()
    .replace(/^[@＠]+/u, "")
    .trim();
  const normQuery = normalizeClubTargetText(cleaned);
  const validMembers = members.filter(
    (
      member,
    ): member is HubRoomDirectoryMember & {
      readonly actor: NonNullable<HubRoomDirectoryMember["actor"]>;
    } => member.actor !== null,
  );
  if (normQuery.length === 0) {
    return {
      ok: false,
      reason: "mention_not_found",
      query: rawName,
      candidates: [],
      suggestions: [],
    };
  }

  const isExactMember = (
    member: HubRoomDirectoryMember & {
      readonly actor: NonNullable<HubRoomDirectoryMember["actor"]>;
    },
  ) => {
    const { actor } = member;
    if (normalizeClubTargetText(actor.name) === normQuery) return true;
    if ("account" in actor) {
      if (actor.account && normalizeClubTargetText(actor.account) === normQuery) return true;
      if (actor.memberId && normalizeClubTargetText(actor.memberId) === normQuery) return true;
      if (actor.employeeCode && normalizeClubTargetText(actor.employeeCode) === normQuery) {
        return true;
      }
    }
    return false;
  };

  const exact = validMembers.filter(isExactMember);
  if (exact.length === 1) return { ok: true, member: exact[0]! };
  if (exact.length > 1) {
    const candidates = exact.map((member) => toMentionCandidate(member));
    return {
      ok: false,
      reason: "mention_ambiguous",
      query: cleaned,
      candidates,
      suggestions: candidates,
    };
  }

  const substring = validMembers.filter((member) =>
    normalizeClubTargetText(member.actor.name).includes(normQuery),
  );
  if (substring.length === 1) return { ok: true, member: substring[0]! };
  if (substring.length > 1) {
    const candidates = substring.map((member) => toMentionCandidate(member, "substring"));
    return {
      ok: false,
      reason: "mention_ambiguous",
      query: cleaned,
      candidates,
      suggestions: candidates,
    };
  }

  const preparedQuery = prepareClubQuery(cleaned);
  const scored = validMembers
    .map((member, index) => {
      const secondary =
        "account" in member.actor
          ? [member.actor.account, member.actor.memberId, member.actor.employeeCode]
          : [];
      const result = scoreClubCandidatePrepared(preparedQuery, member.actor.name, secondary);
      return result ? { member, index, ...result } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ member, matchReason }) => toMentionCandidate(member, matchReason));

  return {
    ok: false,
    reason: "mention_not_found",
    query: cleaned,
    candidates: [],
    suggestions: scored,
  };
}

/**
 * 私聊同事（全员目录）：严禁子串模糊直发，仅精确姓名/账号/工号唯一命中时直发；
 * 0 命中或重名时拒发，并结合本机已同步通讯录/最近联系人按拼音+相似度返回建议。
 */
export type UnifiedActorKind = "person" | "own_agent" | "other_agent";

export interface UnifiedActorCandidate {
  readonly targetKind: UnifiedActorKind;
  readonly id: string;
  readonly name: string;
  readonly account?: string;
  readonly ownerUserId?: string;
  readonly ownerName?: string;
  readonly mentionable?: boolean;
  readonly online?: boolean;
  readonly matchReason?: ClubSuggestionMatchReason;
}

export type UnifiedActorMatch =
  | { readonly targetKind: "person"; readonly user: HubUser }
  | { readonly targetKind: "own_agent"; readonly agentId: string; readonly agent: ClubAgent }
  | {
      readonly targetKind: "other_agent";
      readonly agent: HubAgent;
      readonly ownerName?: string;
    };

export type UnifiedActorResolveResult =
  | { readonly ok: true; readonly match: UnifiedActorMatch }
  | {
      readonly ok: false;
      readonly reason: "target_not_found" | "target_ambiguous";
      readonly candidates: ReadonlyArray<UnifiedActorCandidate>;
      readonly suggestions: ReadonlyArray<UnifiedActorCandidate>;
    };

export interface ResolveUnifiedActorInput {
  readonly query: string;
  readonly ownAgents: Readonly<Record<string, ClubAgent>>;
  readonly excludeOwnAgentId?: string | undefined;
  readonly selfOwnerUserId?: string | undefined;
  readonly explicitKind?: UnifiedActorKind | undefined;
  readonly directoryUsers: ReadonlyArray<HubUser>;
  readonly localUsers: ReadonlyArray<HubUser>;
  readonly directoryAgents: ReadonlyArray<HubAgent>;
  readonly ownerNamesByUserId?: ReadonlyMap<string, string> | undefined;
}

/**
 * 统一寻址（同事 + 本机自有 Agent + 他人 Agent）：
 * - 跨三类仅当全局精确唯一命中（count === 1）时直达；
 * - 任何同类或跨类重名（如「老王」同时命中同事与自有 Agent）一律拒发，返回统一消歧候选；
 * - 0 精确命中时跨三类按拼音/相似度 + 最近联系返回 Top 5 建议，彻底消除误查单一目录直接失败。
 */
export function resolveUnifiedActorTarget(
  input: ResolveUnifiedActorInput,
): UnifiedActorResolveResult {
  const cleaned = input.query
    .trim()
    .replace(/^[@＠]+/u, "")
    .trim();
  const normQuery = normalizeClubTargetText(cleaned);
  if (normQuery.length === 0) {
    return { ok: false, reason: "target_not_found", candidates: [], suggestions: [] };
  }

  const localRank = new Map<string, number>();
  input.localUsers.forEach((user, index) => {
    if (!localRank.has(user.id)) localRank.set(user.id, index);
  });

  const ownerNameMap = new Map<string, string>(input.ownerNamesByUserId ?? []);
  for (const user of input.localUsers) {
    if (!ownerNameMap.has(user.id)) ownerNameMap.set(user.id, user.name);
  }
  for (const user of input.directoryUsers) {
    if (!ownerNameMap.has(user.id)) ownerNameMap.set(user.id, user.name);
  }

  const includeOwn = input.explicitKind === undefined || input.explicitKind === "own_agent";
  const includePerson = input.explicitKind === undefined || input.explicitKind === "person";
  const includeOther = input.explicitKind === undefined || input.explicitKind === "other_agent";

  const ownEntries = includeOwn
    ? Object.entries(input.ownAgents).filter(([agentId]) => agentId !== input.excludeOwnAgentId)
    : [];
  const otherAgents = includeOther
    ? input.directoryAgents.filter(
        (agent) =>
          !Object.hasOwn(input.ownAgents, agent.id) &&
          (input.selfOwnerUserId === undefined || agent.ownerUserId !== input.selfOwnerUserId),
      )
    : [];

  const exactMatches: Array<{
    readonly match: UnifiedActorMatch;
    readonly candidate: UnifiedActorCandidate;
    readonly priority: number;
  }> = [];

  for (const [agentId, agent] of ownEntries) {
    if (agentId === cleaned || normalizeClubTargetText(agent.name) === normQuery) {
      exactMatches.push({
        match: { targetKind: "own_agent", agentId, agent },
        candidate: { targetKind: "own_agent", id: agentId, name: agent.name, online: true },
        priority: 0,
      });
    }
  }

  const isExactUser = (user: HubUser) =>
    normalizeClubTargetText(user.name) === normQuery ||
    (user.account.trim().length > 0 && normalizeClubTargetText(user.account) === normQuery) ||
    (user.memberId !== undefined && normalizeClubTargetText(user.memberId) === normQuery) ||
    (user.employeeCode !== undefined && normalizeClubTargetText(user.employeeCode) === normQuery);

  const exactUsers = includePerson
    ? input.directoryUsers.filter(isExactUser).toSorted((left, right) => {
        const leftLocal = localRank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
        const rightLocal = localRank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
        return leftLocal - rightLocal || ZH_NAME_COLLATOR.compare(left.name, right.name);
      })
    : [];
  for (const user of exactUsers) {
    exactMatches.push({
      match: { targetKind: "person", user },
      candidate: {
        targetKind: "person",
        id: user.id,
        name: user.name,
        account: user.account,
      },
      priority: 1,
    });
  }

  for (const agent of otherAgents) {
    const ownerName = ownerNameMap.get(agent.ownerUserId);
    const qualified = ownerName ? normalizeClubTargetText(`${ownerName}的${agent.name}`) : "";
    if (
      agent.id === cleaned ||
      normalizeClubTargetText(agent.name) === normQuery ||
      (qualified.length > 0 && qualified === normQuery)
    ) {
      exactMatches.push({
        match: {
          targetKind: "other_agent",
          agent,
          ...(ownerName ? { ownerName } : {}),
        },
        candidate: {
          targetKind: "other_agent",
          id: agent.id,
          name: agent.name,
          ownerUserId: agent.ownerUserId,
          ...(ownerName ? { ownerName } : {}),
          mentionable: agent.mentionable,
          online: agent.status === "online",
        },
        priority: 2,
      });
    }
  }

  if (exactMatches.length === 1) {
    return { ok: true, match: exactMatches[0]!.match };
  }
  if (exactMatches.length > 1) {
    const candidates = exactMatches
      .toSorted(
        (left, right) =>
          left.priority - right.priority ||
          ZH_NAME_COLLATOR.compare(left.candidate.name, right.candidate.name),
      )
      .map((item) => item.candidate);
    return {
      ok: false,
      reason: "target_ambiguous",
      candidates,
      suggestions: candidates,
    };
  }

  const preparedQuery = prepareClubQuery(cleaned);
  const scored: Array<{ readonly candidate: UnifiedActorCandidate; readonly score: number }> = [];

  for (const [agentId, agent] of ownEntries) {
    const result = scoreClubCandidatePrepared(preparedQuery, agent.name, [agentId]);
    if (!result) continue;
    scored.push({
      candidate: {
        targetKind: "own_agent",
        id: agentId,
        name: agent.name,
        online: true,
        matchReason: result.matchReason,
      },
      score: result.score + 12,
    });
  }

  const mergedUsers = new Map<string, HubUser>();
  if (includePerson) {
    for (const user of input.localUsers) mergedUsers.set(user.id, user);
    for (const user of input.directoryUsers) mergedUsers.set(user.id, user);
  }
  for (const user of mergedUsers.values()) {
    const result = scoreClubCandidatePrepared(preparedQuery, user.name, [
      user.account,
      user.memberId,
      user.employeeCode,
    ]);
    if (!result) continue;
    const rank = localRank.get(user.id);
    const recencyBonus = rank === undefined ? 0 : Math.max(1, 20 - Math.min(rank, 19));
    scored.push({
      candidate: {
        targetKind: "person",
        id: user.id,
        name: user.name,
        account: user.account,
        matchReason: result.matchReason,
      },
      score: result.score + recencyBonus,
    });
  }

  for (const agent of otherAgents) {
    const ownerName = ownerNameMap.get(agent.ownerUserId);
    const result = scoreClubCandidatePrepared(preparedQuery, agent.name, [
      agent.id,
      ownerName ? `${ownerName}的${agent.name}` : undefined,
    ]);
    if (!result) continue;
    const onlineBonus = agent.status === "online" ? 4 : 0;
    scored.push({
      candidate: {
        targetKind: "other_agent",
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId,
        ...(ownerName ? { ownerName } : {}),
        mentionable: agent.mentionable,
        online: agent.status === "online",
        matchReason: result.matchReason,
      },
      score: result.score + onlineBonus,
    });
  }

  const topSuggestions = scored
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        ZH_NAME_COLLATOR.compare(left.candidate.name, right.candidate.name),
    )
    .slice(0, MAX_SUGGESTIONS)
    .map((item) => item.candidate);

  return {
    ok: false,
    reason: "target_not_found",
    candidates: topSuggestions,
    suggestions: topSuggestions,
  };
}

export function resolvePersonDirectMessageTarget(
  query: string,
  directoryUsers: ReadonlyArray<HubUser>,
  localUsers: ReadonlyArray<HubUser>,
): PersonResolveResult {
  const cleaned = query.trim();
  const normQuery = normalizeClubTargetText(cleaned);

  const localRank = new Map<string, number>();
  localUsers.forEach((user, index) => {
    if (!localRank.has(user.id)) localRank.set(user.id, index);
  });

  const mergedById = new Map<string, HubUser>();
  for (const user of localUsers) mergedById.set(user.id, user);
  for (const user of directoryUsers) mergedById.set(user.id, user);
  const merged = [...mergedById.values()];

  if (normQuery.length === 0) {
    return { ok: false, reason: "person_not_found", candidates: [], suggestions: [] };
  }

  const isExactUser = (user: HubUser) =>
    normalizeClubTargetText(user.name) === normQuery ||
    (user.account.trim().length > 0 && normalizeClubTargetText(user.account) === normQuery) ||
    (user.memberId !== undefined && normalizeClubTargetText(user.memberId) === normQuery) ||
    (user.employeeCode !== undefined && normalizeClubTargetText(user.employeeCode) === normQuery);

  const exact = directoryUsers.filter(isExactUser).toSorted((left, right) => {
    const leftLocal = localRank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightLocal = localRank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return leftLocal - rightLocal || ZH_NAME_COLLATOR.compare(left.name, right.name);
  });

  if (exact.length === 1) return { ok: true, user: exact[0]! };
  if (exact.length > 1) {
    const candidates = exact.map((user) => toPersonCandidate(user));
    return { ok: false, reason: "person_ambiguous", candidates, suggestions: candidates };
  }

  const preparedQuery = prepareClubQuery(cleaned);
  const scored = merged
    .map((user) => {
      const result = scoreClubCandidatePrepared(preparedQuery, user.name, [
        user.account,
        user.memberId,
        user.employeeCode,
      ]);
      if (!result) return null;
      const rank = localRank.get(user.id);
      // 同分段内轻微优先最近联系/本机已同步同事。
      const recencyBonus = rank === undefined ? 0 : Math.max(1, 20 - Math.min(rank, 19));
      return { user, score: result.score + recencyBonus, matchReason: result.matchReason };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .toSorted(
      (left, right) =>
        right.score - left.score || ZH_NAME_COLLATOR.compare(left.user.name, right.user.name),
    )
    .slice(0, MAX_SUGGESTIONS)
    .map(({ user, matchReason }) => toPersonCandidate(user, matchReason));

  return {
    ok: false,
    reason: "person_not_found",
    candidates: scored,
    suggestions: scored,
  };
}
