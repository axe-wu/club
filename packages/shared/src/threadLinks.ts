import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { clubWebBase } from "./url.ts";

import {
  CLUB_HOSTED_APP_URL,
  DEFAULT_HOSTED_APP_URL,
  STAGING_HOSTED_APP_URL,
} from "./connectAuth.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const LEGACY_REMOTE_PREFIX = "t3://thread/";
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
// Only recognized task URLs can enter the Markdown renderer as internal links.
export function normalizeLegacyThreadHref(href: string): string {
  if (href.startsWith(CLUB_THREAD_PREFIX)) {
    const link = parseHostedThreadLink(href.slice(CLUB_THREAD_PREFIX.length));
    if (link) return threadLinkHref(link);
  }
  return href.startsWith(LEGACY_REMOTE_PREFIX)
    ? V2_PREFIX + href.slice(LEGACY_REMOTE_PREFIX.length)
    : href;
}

const CLUB_THREAD_PREFIX = "club://threads/";
const LEGACY_PREFIXES = [
  DEFAULT_HOSTED_APP_URL,
  CLUB_HOSTED_APP_URL,
  STAGING_HOSTED_APP_URL,
  "https://app.t3.codes",
].map((base) => `${base}/threads/`);

function threadPrefix(origin?: string): string {
  const base = clubWebBase(origin);
  return base ? base + "/threads/" : CLUB_THREAD_PREFIX;
}

const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+";
const THREAD_HREF = String.raw`(?:t3-thread:\/\/v[12]\/|t3:\/\/thread\/)`;
// A label stops at any bracket, so a run of unclosed brackets is scanned once, not once per bracket.
const LABEL = String.raw`[^[\]\n]*`;
function linkPatterns(origin?: string) {
  const prefix = threadPrefix(origin);
  const prefixes = [...new Set([prefix, CLUB_THREAD_PREFIX, ...LEGACY_PREFIXES])];
  const HOSTED_LINK = `(?:${prefixes
    .map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
    .join("|")})${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
  // Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
  // nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
  const pattern = new RegExp(
    [
      String.raw`\\[!-/:-@[-\`{-~]`,
      String.raw`(?<fence>(\`{3,}|~{3,})[\s\S]*?(?:\2|$))`,
      String.raw`(?<span>(\`+)[^\n]*?\4)`,
      // A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
      String.raw`\[(?<label>${LABEL})\]\((?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>|(?<href>${THREAD_HREF}[^\s>)]+|${HOSTED_LINK}))\)`,
      String.raw`\[${LABEL}\]\((?:<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)`,
      String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
      // After a URL character the hosted link is part of a longer URL, such as a redirect target.
      String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?<bare>${HOSTED_LINK})(?![\w%/?#-])`,
    ].join("|"),
    "g",
  );

  return { prefix, prefixes, pattern };
}

let links = linkPatterns();

/** Called at app startup. Only a configured web app can claim links on its own host and path. */
export function configureThreadLinks(origin?: string) {
  links = linkPatterns(origin);
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/** A v1 link names no environment; the message's own, or a unique match, stands in. */
export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** An installed Club client can open a task even when no website is deployed. */
export function hostedThreadLink(ref: ScopedThreadRef, origin?: string): string {
  const prefix = origin ? threadPrefix(origin) : links.prefix;
  return prefix + hostedSegment(ref.environmentId) + "/" + hostedSegment(ref.threadId);
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseHostedThreadLink(path: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(path);
  if (!match) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(match[1]!)));
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(match[2]!)));
    return environmentId === null || threadId === null ? null : { environmentId, threadId };
  } catch {
    return null;
  }
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself.
 */
export function parseThreadLinkHref(href: string): ThreadLink | null {
  const hostedPrefix = links.prefixes.find((prefix) => href.startsWith(prefix));
  if (hostedPrefix) return parseHostedThreadLink(href.slice(hostedPrefix.length));
  if (href.startsWith(V1_PREFIX)) {
    const threadId = Option.getOrNull(decodeThreadId(href.slice(V1_PREFIX.length)));
    return threadId === null ? null : { environmentId: null, threadId };
  }
  const normalized = normalizeLegacyThreadHref(href);
  if (!normalized.startsWith(V2_PREFIX)) return null;
  const path = normalized.slice(V2_PREFIX.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, slash)));
  const threadId = Option.getOrNull(decodeThreadId(path.slice(slash + 1)));
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** The threads a link can name, in its own environment or else the message's: as written, then decoded. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const environmentId = link.environmentId ?? messageEnvironmentId;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  const written = { environmentId, threadId: link.threadId };
  return decodedId === null ? [written] : [written, { environmentId, threadId: decodedId }];
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  if (link.environmentId !== null) return null;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  for (const threadId of decodedId === null ? [link.threadId] : [link.threadId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

function threadLinkHref(link: ThreadLink): string {
  return link.environmentId === null
    ? `${V1_PREFIX}${link.threadId}`
    : `${V2_PREFIX}${link.environmentId}/${link.threadId}`;
}

const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/[[\]\\\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

/** What a person copies out of Club: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  return (
    markdown.includes(LEGACY_REMOTE_PREFIX) ||
    markdown.includes(`${THREAD_LINK_PROTOCOL}://v`) ||
    links.prefixes.some((prefix) => markdown.includes(prefix))
  );
}

/** GFM and native Markdown both leave a bare custom scheme as plain text. */
export function* bareClubThreadLinks(markdown: string) {
  if (!markdown.includes(CLUB_THREAD_PREFIX)) return;
  const pattern = new RegExp(links.pattern);
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const href = match.groups?.bare;
    if (href?.startsWith(CLUB_THREAD_PREFIX) && parseThreadLinkHref(href)) {
      yield { index: match.index, href };
    }
  }
}

export function autolinkClubThreads(markdown: string): string {
  let start = 0;
  let result = "";
  for (const { index, href } of bareClubThreadLinks(markdown)) {
    result += markdown.slice(start, index) + "<" + href + ">";
    start = index + href.length;
  }
  return start ? result + markdown.slice(start) : markdown;
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  // Hermes' matchAll yields matches without `groups`; exec keeps them.
  const pattern = new RegExp(links.pattern);
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const href =
      match.groups?.angleHref ?? match.groups?.href ?? match.groups?.autolink ?? match.groups?.bare;
    const link = href === undefined ? null : parseThreadLinkHref(href);
    if (link === null) continue;
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(`${ref.environmentId}/${ref.threadId}`, ref);
    }
  }
  return [...refs.values()];
}

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(
  markdown: string,
  replace: (link: ThreadLink, label: string | undefined) => string | undefined,
): string {
  if (!hasThreadLinks(markdown)) return markdown;
  return markdown.replace(links.pattern, (source, ...args) => {
    const groups = args.at(-1) as Partial<
      Record<"angleHref" | "href" | "autolink" | "bare" | "label", string>
    >;
    const href = groups.angleHref ?? groups.href ?? groups.autolink ?? groups.bare;
    const link = href === undefined ? null : parseThreadLinkHref(href);
    return (link && replace(link, groups.label)) ?? source;
  });
}
