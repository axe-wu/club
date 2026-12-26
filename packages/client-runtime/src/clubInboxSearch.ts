import type {
  ClubAgent,
  EnvironmentId,
  HubLocalRoomSummary,
  OrchestrationV2ClubThread,
  ThreadId,
} from "@t3tools/contracts";
import { stripClubMarkdownPreview } from "@t3tools/shared/clubMessagePreview";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";

import { clubNameMatcher } from "./clubHubMentions.ts";
import { resolveClubHubDmPeer } from "./clubHubOutreach.ts";
import { isActiveLocalGroupClub, normalizeLocalGroupMemberIds } from "./clubLocalGroup.ts";
import { scopeThreadRef, scopedThreadKey } from "./environment/index.ts";
import { threadSearchMatchKey, type EnvironmentThreadSearchMatch } from "./state/threadSearch.ts";

export type ClubInboxSearchMatchReason = "name" | "member" | "content";

export interface ClubInboxSearchThreadInput {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly createdAt: string;
  readonly linkOrigin?: unknown;
  readonly club?: OrchestrationV2ClubThread | undefined;
}

interface ClubInboxSearchResultBase {
  readonly key: string;
  readonly title: string;
  readonly matchReason: ClubInboxSearchMatchReason;
  readonly activityAt: number;
  readonly matchedMembers: readonly string[];
}

export type ClubInboxSearchResult<
  T extends ClubInboxSearchThreadInput = ClubInboxSearchThreadInput,
> =
  | (ClubInboxSearchResultBase & {
      readonly kind: "thread";
      readonly thread: T;
      readonly searchMatch: EnvironmentThreadSearchMatch | null;
    })
  | (ClubInboxSearchResultBase & {
      readonly kind: "agent";
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly agent: ClubAgent;
      readonly matchReason: "name";
      readonly matchedMembers: readonly [];
    })
  | (ClubInboxSearchResultBase & {
      readonly kind: "hubRoom";
      readonly room: HubLocalRoomSummary;
      readonly lastMessagePreview: string;
    });

const MATCH_REASON_RANK: Record<ClubInboxSearchMatchReason, number> = {
  name: 0,
  member: 1,
  content: 2,
};

const nameMatchQuality = (title: string, foldedQuery: string) => {
  const foldedTitle = foldSearchQuery(title);
  return foldedTitle === foldedQuery ? 0 : foldedTitle.startsWith(foldedQuery) ? 1 : 2;
};

const resolveMatchReason = (
  nameMatched: boolean,
  memberMatched: boolean,
  contentMatched: boolean,
): ClubInboxSearchMatchReason | null =>
  nameMatched ? "name" : memberMatched ? "member" : contentMatched ? "content" : null;

interface LocalDmCandidate<T extends ClubInboxSearchThreadInput> {
  readonly result: Extract<ClubInboxSearchResult<T>, { readonly kind: "thread" }>;
  readonly isSettled: boolean;
  readonly isCanonical: boolean;
  readonly isHidden: boolean;
}

const compareLocalDmCandidate = <T extends ClubInboxSearchThreadInput>(
  left: LocalDmCandidate<T>,
  right: LocalDmCandidate<T>,
) =>
  MATCH_REASON_RANK[left.result.matchReason] - MATCH_REASON_RANK[right.result.matchReason] ||
  Number(left.isSettled) - Number(right.isSettled) ||
  Number(right.isCanonical) - Number(left.isCanonical) ||
  Number(left.isHidden) - Number(right.isHidden) ||
  right.result.activityAt - left.result.activityAt ||
  left.result.thread.id.localeCompare(right.result.thread.id);

/** 桌面端与移动端共用的消息收件箱统一搜索（拼音、多词、成员名、隐藏房与相关度排序）。 */
export function searchClubInbox<T extends ClubInboxSearchThreadInput>(input: {
  readonly query: string;
  readonly threads: readonly T[];
  readonly settledThreadKeys: ReadonlySet<string>;
  readonly hiddenThreadKeys?: ReadonlySet<string>;
  readonly agentsByEnvironment: ReadonlyMap<EnvironmentId, Readonly<Record<string, ClubAgent>>>;
  readonly ownedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly hubRooms: readonly HubLocalRoomSummary[];
  readonly currentUserId: string | null;
  readonly serverMatchByKey: ReadonlyMap<string, EnvironmentThreadSearchMatch>;
  readonly inboxMessageAt: (thread: T) => number;
  readonly resolveRoomName: (room: HubLocalRoomSummary) => string;
  readonly formatRoomMessagePreview?: (text: string) => string;
  readonly threadMessagePreview?: (thread: T) => string;
}): ClubInboxSearchResult<T>[] {
  const foldedQuery = foldSearchQuery(input.query);
  if (foldedQuery.length === 0) return [];
  const tokens = foldedQuery.split(" ");
  const matchesPinyinOrSubstring = clubNameMatcher(input.query);
  const matchesTokens = (text: string) => {
    const folded = foldSearchQuery(text);
    return tokens.every((token) => folded.includes(token));
  };
  const matchesName = (text: string) =>
    text.length > 0 && (matchesPinyinOrSubstring(text) || matchesTokens(text));
  const formatRoomPreview = input.formatRoomMessagePreview ?? stripClubMarkdownPreview;
  const matchMultiToken = (
    title: string,
    names: readonly string[],
    nameMatched: boolean,
    matchedCount: number,
  ) =>
    !nameMatched &&
    matchedCount === 0 &&
    tokens.length > 1 &&
    matchesTokens([title, ...names].join(" "));

  const existingDmAgentKeys = new Set<string>();
  const bestDmByAgentKey = new Map<string, LocalDmCandidate<T>>();
  const results: ClubInboxSearchResult<T>[] = [];

  for (const thread of input.threads) {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const serverMatch =
      input.serverMatchByKey.get(
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ) ?? null;
    const previewText = serverMatch === null ? input.threadMessagePreview?.(thread) : undefined;
    const hasContentMatch =
      serverMatch !== null || (Boolean(previewText) && matchesTokens(previewText!));
    const rawActivityAt = input.inboxMessageAt(thread);
    const activityAt = Number.isFinite(rawActivityAt) ? rawActivityAt : 0;

    if (thread.club?.kind === "dm") {
      const agentId = thread.club.agentId;
      const agentKey = agentId ? `${thread.environmentId}:${agentId}` : null;
      if (agentKey) existingDmAgentKeys.add(agentKey);
      const title =
        (agentId ? input.agentsByEnvironment.get(thread.environmentId)?.[agentId]?.name : null) ??
        thread.title;
      const matchReason = resolveMatchReason(
        matchesName(title) || (thread.title !== title && matchesName(thread.title)),
        false,
        hasContentMatch,
      );
      if (!matchReason) continue;
      const candidate: LocalDmCandidate<T> = {
        result: {
          kind: "thread",
          key: threadKey,
          thread,
          title,
          matchReason,
          activityAt,
          searchMatch: matchReason === "content" ? serverMatch : null,
          matchedMembers: [],
        },
        isSettled: input.settledThreadKeys.has(threadKey),
        isCanonical: agentId !== undefined && thread.id === agentId && thread.linkOrigin == null,
        isHidden: input.hiddenThreadKeys?.has(threadKey) ?? false,
      };
      if (agentKey === null) {
        results.push(candidate.result);
      } else {
        const current = bestDmByAgentKey.get(agentKey);
        if (!current || compareLocalDmCandidate(candidate, current) < 0) {
          bestDmByAgentKey.set(agentKey, candidate);
        }
      }
      continue;
    }

    if (isActiveLocalGroupClub(thread.club)) {
      const clubAgents = input.agentsByEnvironment.get(thread.environmentId);
      const memberNames = normalizeLocalGroupMemberIds(
        thread.club.agentId,
        thread.club.memberAgentIds,
      )
        .map((id) => clubAgents?.[id]?.name)
        .filter((name): name is string => Boolean(name));
      const nameMatched = matchesName(thread.title);
      const matchedMembers = memberNames.filter(matchesName);
      const matchReason = resolveMatchReason(
        nameMatched,
        matchedMembers.length > 0 ||
          matchMultiToken(thread.title, memberNames, nameMatched, matchedMembers.length),
        hasContentMatch,
      );
      if (!matchReason) continue;
      results.push({
        kind: "thread",
        key: threadKey,
        thread,
        title: thread.title,
        matchReason,
        activityAt,
        searchMatch: matchReason === "content" ? serverMatch : null,
        matchedMembers,
      });
    }
  }

  for (const candidate of bestDmByAgentKey.values()) results.push(candidate.result);

  for (const [environmentId, clubAgents] of input.agentsByEnvironment) {
    if (!input.ownedEnvironmentIds.has(environmentId)) continue;
    for (const [agentId, agent] of Object.entries(clubAgents)) {
      if (existingDmAgentKeys.has(`${environmentId}:${agentId}`)) continue;
      const isInSetup = agent.setupStep !== undefined && agent.setupStep !== "done";
      if ((!isInSetup && agent.modelSelection === null) || !matchesName(agent.name)) continue;
      results.push({
        kind: "agent",
        key: `club-agent:${environmentId}:${agentId}`,
        environmentId,
        agentId,
        agent,
        title: agent.name,
        matchReason: "name",
        activityAt: 0,
        matchedMembers: [],
      });
    }
  }

  for (const room of input.hubRooms) {
    if (room.kind === "task") continue;
    const title = input.resolveRoomName(room);
    const nameMatched = matchesName(title);
    let matchedMembers: string[] = [];
    let searchableMemberNames: string[] = [];

    if (room.kind === "dm_human" || room.kind === "dm_agent") {
      const peer = resolveClubHubDmPeer(room, room.members, input.currentUserId);
      const ownerName =
        room.kind === "dm_agent" && peer && "ownerName" in peer ? peer.ownerName : null;
      if (ownerName && matchesName(ownerName)) matchedMembers = [ownerName];
      searchableMemberNames = [peer?.name, ownerName].filter((n): n is string => Boolean(n));
    } else {
      searchableMemberNames =
        room.memberNames && room.memberNames.length > 0
          ? [...room.memberNames]
          : room.members
              .filter((m) => !(m.actorKind === "user" && m.actorId === input.currentUserId))
              .map((m) => m.name)
              .filter((n): n is string => Boolean(n));
      matchedMembers = searchableMemberNames.filter(matchesName);
    }

    const lastMessagePreview = room.lastMessage ? formatRoomPreview(room.lastMessage.text) : "";
    const matchReason = resolveMatchReason(
      nameMatched,
      matchedMembers.length > 0 ||
        matchMultiToken(title, searchableMemberNames, nameMatched, matchedMembers.length),
      lastMessagePreview.length > 0 && matchesTokens(lastMessagePreview),
    );
    if (!matchReason) continue;

    const rawAt = Date.parse(room.lastMessage?.createdAt ?? room.updatedAt);
    results.push({
      kind: "hubRoom",
      key: `club-group:${room.id}`,
      room,
      title,
      matchReason,
      activityAt: Number.isFinite(rawAt) ? rawAt : 0,
      matchedMembers,
      lastMessagePreview,
    });
  }

  return results.sort(
    (left, right) =>
      MATCH_REASON_RANK[left.matchReason] - MATCH_REASON_RANK[right.matchReason] ||
      (left.matchReason === "name"
        ? nameMatchQuality(left.title, foldedQuery) - nameMatchQuality(right.title, foldedQuery)
        : 0) ||
      right.activityAt - left.activityAt ||
      left.title.localeCompare(right.title, "zh-CN") ||
      left.key.localeCompare(right.key),
  );
}

/** 按稳定展示 key 顺序重排搜索结果，防止异步服务端正文命中到达时抢占已展示的首位或回车目标。 */
export function orderClubInboxSearchResults<T extends ClubInboxSearchThreadInput>(
  results: readonly ClubInboxSearchResult<T>[],
  orderedKeys: readonly string[],
): ClubInboxSearchResult<T>[] {
  if (results.length <= 1 || orderedKeys.length === 0) return [...results];
  const byKey = new Map(results.map((entry) => [entry.key, entry] as const));
  const ordered: ClubInboxSearchResult<T>[] = [];
  for (const key of orderedKeys) {
    const entry = byKey.get(key);
    if (!entry) continue;
    ordered.push(entry);
    byKey.delete(key);
  }
  return [...ordered, ...byKey.values()];
}
