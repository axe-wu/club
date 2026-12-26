import {
  splitClubHubMentions,
  type ClubHubMentionSegment,
} from "@t3tools/client-runtime/club-hub-mentions";
import { clubHubRoomTaskStatusLabel } from "@t3tools/client-runtime/club-task-labels";
import type { HubRoom } from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";
import { mapMarkdownProse } from "../../lib/markdownDocument";

export function hubTaskStatusLabel(
  status: HubRoom["taskStatus"],
  resolve: MessageResolver,
): string {
  return clubHubRoomTaskStatusLabel(status, resolve);
}

export type HubTextSegment = ClubHubMentionSegment;

export { splitClubHubMentions as splitHubMentions };

const HUB_MENTION_HREF_PREFIX = "club-hub-mention:";

export function isHubMentionHref(href: string): boolean {
  return href.startsWith(HUB_MENTION_HREF_PREFIX);
}

export function linkHubMentionsInMarkdown(
  markdown: string,
  mentionNames: ReadonlyArray<string>,
): string {
  if (!/[@＠]/.test(markdown)) return markdown;
  return mapMarkdownProse(markdown, (text) =>
    splitClubHubMentions(text, mentionNames)
      .map((segment) =>
        segment.mention
          ? `[${segment.text.replace(/[\\[\]*_~`]/g, "\\$&")}](${HUB_MENTION_HREF_PREFIX}${encodeURIComponent(segment.text.slice(1))})`
          : segment.text,
      )
      .join(""),
  );
}

const HUB_MENTION_LINK_CACHE_LIMIT = 300;
/** 超长正文不进缓存，避免缓存本身占用过多内存。 */
const HUB_MENTION_LINK_CACHE_MAX_CHARS = 16 * 1024;
const mentionNamesKeys = new WeakMap<ReadonlyArray<string>, string>();
const mentionLinkCache = new Map<string, string>();

/**
 * linkHubMentionsInMarkdown 的记忆化版本：消息列表每次重渲染都会对每条带 @ 的消息重新解析 Markdown，
 * 而房间快照每来一条消息都会生成新的成员名数组，所以按「成员名内容 + 正文」做 LRU 缓存。
 */
export function linkHubMentionsInMarkdownCached(
  markdown: string,
  mentionNames: ReadonlyArray<string>,
): string {
  if (!/[@＠]/.test(markdown)) return markdown;
  if (markdown.length > HUB_MENTION_LINK_CACHE_MAX_CHARS) {
    return linkHubMentionsInMarkdown(markdown, mentionNames);
  }
  let namesKey = mentionNamesKeys.get(mentionNames);
  if (namesKey === undefined) {
    namesKey = mentionNames.join("\u0000");
    mentionNamesKeys.set(mentionNames, namesKey);
  }
  const key = `${namesKey}\u0001${markdown}`;
  const cached = mentionLinkCache.get(key);
  if (cached !== undefined) {
    mentionLinkCache.delete(key);
    mentionLinkCache.set(key, cached);
    return cached;
  }
  const linked = linkHubMentionsInMarkdown(markdown, mentionNames);
  mentionLinkCache.set(key, linked);
  if (mentionLinkCache.size > HUB_MENTION_LINK_CACHE_LIMIT) {
    const oldest = mentionLinkCache.keys().next();
    if (!oldest.done) mentionLinkCache.delete(oldest.value);
  }
  return linked;
}
