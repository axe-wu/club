import { clubDirectoryPinyin, clubDirectoryPinyinQuery } from "@t3tools/shared/clubPinyin";
import type { HubDraftMention, HubRoom } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function clubRoomSupportsMentions(kind: HubRoom["kind"] | undefined): boolean {
  return kind === "group" || kind === "task";
}

export function clubRoomComposerPlaceholder(
  kind: HubRoom["kind"] | undefined,
  resolve: MFunctionType = mFallback,
): string {
  if (kind === "dm_human" || kind === "dm_agent") return resolve(msg("Write a message"));
  if (kind === "task")
    return resolve(msg("Ask a follow-up or add requirements, type @ to choose an agent"));
  return resolve(msg("Send a message, type @ to choose a member or agent"));
}

const MENTION_START = /[\s\p{Ps}\p{Pi},，。！？：；、]/u;
const MENTION_END = /^(?:$|[\s\p{P}])/u;

function matchMentionName(
  text: string,
  marker: number,
  sortedNames: readonly string[],
): string | undefined {
  if (marker > 0 && !MENTION_START.test(text[marker - 1]!)) return undefined;
  const start = marker + 1;
  return sortedNames.find(
    (candidate) =>
      text.startsWith(candidate, start) && MENTION_END.test(text.slice(start + candidate.length)),
  );
}

export interface ClubHubMentionSegment {
  readonly text: string;
  readonly mention: boolean;
  readonly offset: number;
}

/** 桌面端与移动端共用的消息内 `@成员名` 切分边界（仅高亮已知成员，边界与输入框一致）。 */
export function splitClubHubMentions(
  text: string,
  mentionNames: ReadonlyArray<string>,
): readonly ClubHubMentionSegment[] {
  if (!/[@＠]/.test(text)) return [{ text, mention: false, offset: 0 }];
  const names = [...new Set(mentionNames.filter((name) => name.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (names.length === 0) return [{ text, mention: false, offset: 0 }];

  const segments: ClubHubMentionSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(/[@＠]/gu)) {
    const marker = match.index;
    if (marker < last) continue;
    const name = matchMentionName(text, marker, names);
    if (name === undefined) continue;
    if (marker > last)
      segments.push({ text: text.slice(last, marker), mention: false, offset: last });
    const end = marker + 1 + name.length;
    segments.push({ text: text.slice(marker, end), mention: true, offset: marker });
    last = end;
  }
  if (segments.length === 0) return [{ text, mention: false, offset: 0 }];
  if (last < text.length) segments.push({ text: text.slice(last), mention: false, offset: last });
  return segments;
}

type MentionActor = { readonly actorKind: "user" | "agent"; readonly actorId: string };
type MentionCandidate = MentionActor & { readonly name: string };

const actorKey = (actor: MentionActor) => `${actor.actorKind}:${actor.actorId}`;

export function resolveComposerMentions(
  text: string,
  candidates: ReadonlyArray<MentionCandidate>,
  selected: readonly HubDraftMention[] = [],
): MentionActor[] {
  const byName = new Map<string, Map<string, MentionActor>>();
  for (const { name, actorKind, actorId } of candidates) {
    if (!name) continue;
    const actors = byName.get(name) ?? new Map();
    const actor = { actorKind, actorId };
    actors.set(actorKey(actor), actor);
    byName.set(name, actors);
  }
  const names = [...byName.keys()].sort((left, right) => right.length - left.length);
  const selectedByStart = new Map(selected.map((mention) => [mention.start, mention]));
  const resolved = new Map<string, MentionActor>();
  for (const match of text.matchAll(/[@＠]/gu)) {
    const marker = match.index;
    const name = matchMentionName(text, marker, names);
    if (name === undefined) continue;
    const actors = byName.get(name)!;
    const chosen = selectedByStart.get(marker);
    if (chosen?.name === name) {
      const key = actorKey(chosen);
      const actor = actors.get(key);
      if (actor) resolved.set(key, actor);
    } else if (actors.size === 1) {
      for (const [key, actor] of actors) resolved.set(key, actor);
    }
  }
  return [...resolved.values()];
}

export function rebaseHubDraftMentions(
  before: string,
  after: string,
  selected: readonly HubDraftMention[],
): HubDraftMention[] {
  if (selected.length === 0) return [];
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return selected.flatMap((mention) => {
    const length = mention.name.length + 1;
    const end = mention.start + length;
    if (end > prefix && mention.start < oldEnd) return [];
    const start = end <= prefix ? mention.start : mention.start + newEnd - oldEnd;
    if (
      (start > 0 && !MENTION_START.test(after[start - 1]!)) ||
      !/^[@＠]/u.test(after.slice(start, start + 1)) ||
      !after.startsWith(mention.name, start + 1) ||
      !MENTION_END.test(after.slice(start + length))
    )
      return [];
    return [{ ...mention, start }];
  });
}

export function removeHubDraftMention(
  text: string,
  selected: readonly HubDraftMention[],
  actorId: string,
): { text: string; selected: HubDraftMention[] } {
  let retained = [...selected];
  for (const mention of [...selected].sort((a, b) => b.start - a.start)) {
    if (mention.actorKind !== "agent" || mention.actorId !== actorId) continue;
    const end = mention.start + mention.name.length + 1;
    const next = text.slice(0, mention.start) + text.slice(end + (text[end] === " " ? 1 : 0));
    retained = rebaseHubDraftMentions(
      text,
      next,
      retained.filter((item) => item.start !== mention.start),
    );
    text = next;
  }
  return { text, selected: retained };
}

/** 会话预览前缀，产品口径「[有人@]」；显示处解析。 */
export const CLUB_UNREAD_MENTION_LABEL = msg("Mentioned you");

type MentionMessage = {
  readonly seq: number | null;
  readonly senderKind: string;
  readonly senderId: string;
  readonly mentions: ReadonlyArray<MentionActor>;
};

function messageMentionsCurrentUser(currentUserId: string, message: MentionMessage): boolean {
  if (message.senderKind === "user" && message.senderId === currentUserId) return false;
  for (const mention of message.mentions) {
    if (mention.actorKind === "user" && mention.actorId === currentUserId) return true;
  }
  return false;
}

/** 已提交、未读、他人发出且 @ 了当前用户的消息存在时为 true；读到该序号后自动清除。 */
export function hasUnreadClubMention(
  currentUserId: string,
  lastReadSeq: number,
  messages: Iterable<MentionMessage>,
): boolean {
  for (const message of messages) {
    if (message.seq === null || message.seq <= lastReadSeq) continue;
    if (messageMentionsCurrentUser(currentUserId, message)) return true;
  }
  return false;
}

/**
 * 适用于按 seq 升序排列（seq === null 的本地未提交消息排在末尾）的消息数组：
 * 倒序扫描并在遇到首个 seq <= lastReadSeq 时立即终止，将复杂度从 O(M_total) 降为 O(M_unread)。
 */
export function hasUnreadClubMentionInSortedMessages(
  currentUserId: string,
  lastReadSeq: number,
  messages: ReadonlyArray<MentionMessage>,
): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.seq === null) continue;
    if (message.seq <= lastReadSeq) break;
    if (messageMentionsCurrentUser(currentUserId, message)) return true;
  }
  return false;
}

export function clubNameMatcher(query: string) {
  const text = query.trim().toLowerCase();
  const queryKey = clubDirectoryPinyinQuery(text);
  return (name: string) => {
    if (name.toLowerCase().includes(text)) return true;
    if (!queryKey) return false;
    const keys = clubDirectoryPinyin(name);
    return keys.includes(queryKey.key) || queryKey.fuzzy(keys.split(" ", 1)[0]!);
  };
}
