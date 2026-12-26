import type { ClubAgent } from "@t3tools/contracts";
import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { collectComposerInlineTokens } from "./composerInlineTokens.ts";

export type ClubMentionOption = readonly [id: string, agent: Pick<ClubAgent, "name" | "avatarUrl">];

export function filterClubMentionOptions(
  clubAgents:
    | Readonly<Record<string, Pick<ClubAgent, "name" | "avatarUrl" | "modelSelection">>>
    | undefined,
  primaryAgentId: string | undefined,
): ReadonlyArray<ClubMentionOption> {
  if (!clubAgents) return [];
  return Object.entries(clubAgents)
    .filter(([id, agent]) => id === primaryAgentId || agent.modelSelection != null)
    .map(([id, agent]) => [id, { name: agent.name, avatarUrl: agent.avatarUrl }] as const);
}

type ClubMention = {
  readonly id: string;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly selected: boolean;
};

const markdownParser = unified().use(remarkParse);
const nameKey = (name: string) => name.trim().toLocaleLowerCase();
const searchKey = (name: string) => nameKey(name).replace(/\s/gu, "");
const CLUB_AGENT_MENTION = "club-agent:";
const nameChar = /^[\p{L}\p{N}_-]/u;

export function formatClubAgentMention(id: string, name: string) {
  return `@"${CLUB_AGENT_MENTION}${encodeURIComponent(id)}/${encodeURIComponent(name)}"`;
}

export function readClubAgentMention(path: string) {
  if (!path.startsWith(CLUB_AGENT_MENTION)) return null;
  const [id, name, extra] = path.slice(CLUB_AGENT_MENTION.length).split("/");
  if (!id || !name || extra !== undefined) return null;
  try {
    return { id: decodeURIComponent(id), name: decodeURIComponent(name) };
  } catch {
    return null;
  }
}

function uniqueAgentNames(options: ReadonlyArray<ClubMentionOption>) {
  const counts = new Map<string, number>();
  for (const [, agent] of options) {
    const key = nameKey(agent.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return options.filter(([, agent]) => counts.get(nameKey(agent.name)) === 1);
}

export function isUniqueClubAgentName(
  options: ReadonlyArray<ClubMentionOption>,
  agentId: string,
): boolean {
  const target = options.find(([id]) => id === agentId);
  if (!target) return false;
  const key = nameKey(target[1].name);
  let count = 0;
  for (const [, agent] of options) {
    if (nameKey(agent.name) === key) count += 1;
    if (count > 1) return false;
  }
  return count === 1;
}

export function searchClubMentions(
  options: ReadonlyArray<ClubMentionOption>,
  query: string,
  config?: { readonly includeDuplicates?: boolean },
) {
  const key = searchKey(query);
  const candidates = config?.includeDuplicates ? options : uniqueAgentNames(options);
  return candidates.filter(([, agent]) => searchKey(agent.name).includes(key));
}

export function residualClubRecipients(
  text: string,
  clubRecipients: ReadonlyArray<string> | undefined,
  options: ReadonlyArray<ClubMentionOption>,
): ReadonlyArray<string> {
  if (!clubRecipients || clubRecipients.length === 0) return [];
  const textMentioned = new Set(resolveClubMentions(text, options).recipients);
  const validIds = new Set(options.map(([id]) => id));
  const result: string[] = [];
  for (const id of clubRecipients) {
    if (validIds.has(id) && !textMentioned.has(id) && !result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

function collectClubMentions(text: string, options: ReadonlyArray<ClubMentionOption>) {
  const mentions: ClubMention[] = [];
  if (!/[@＠]/u.test(text)) return mentions;
  const names = [...uniqueAgentNames(options)].sort((a, b) => b[1].name.length - a[1].name.length);
  const visit = (node: Root | RootContent) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const value = text.slice(start, end);
      const selected = collectComposerInlineTokens(`${value} `).flatMap((token) => {
        if (token.type !== "mention") return [];
        const mention = readClubAgentMention(token.value);
        return mention ? [{ ...mention, start: token.start, end: token.end, selected: true }] : [];
      });
      const found = [...selected];
      for (const match of value.matchAll(/[@＠]/gu)) {
        const at = match.index;
        if (at === undefined) continue;
        if (selected.some((mention) => at >= mention.start && at < mention.end)) continue;
        const before = Array.from(value.slice(Math.max(0, at - 2), at)).at(-1) ?? "";
        if (before === "\\" || (nameChar.test(before) && !/\p{Script=Han}/u.test(before))) continue;
        const target = names.find(
          ([, agent]) =>
            nameKey(value.slice(at + 1, at + 1 + agent.name.length)) === nameKey(agent.name) &&
            !nameChar.test(value.slice(at + 1 + agent.name.length)),
        );
        if (target) {
          found.push({
            id: target[0],
            name: target[1].name,
            start: at,
            end: at + 1 + target[1].name.length,
            selected: false,
          });
        }
      }
      mentions.push(
        ...found.map((mention) => ({
          ...mention,
          start: start + mention.start,
          end: start + mention.end,
        })),
      );
      return;
    }
    if (node.type === "blockquote" || node.type === "link" || node.type === "linkReference") return;
    if ("children" in node) node.children.forEach(visit);
  };
  visit(markdownParser.parse(text) as Root);
  return mentions.sort((a, b) => a.start - b.start);
}

export function updateClubMentionRecipients(
  text: string,
  options: ReadonlyArray<ClubMentionOption>,
  recipients: ReadonlyArray<string>,
) {
  const selected = new Set(recipients);
  const mentions = collectClubMentions(text, options);
  const retained = new Set(mentions.filter(({ id }) => selected.has(id)).map(({ id }) => id));
  let next = text;
  for (const mention of mentions.filter(({ id }) => !selected.has(id)).reverse()) {
    const end = next[mention.end] === " " ? mention.end + 1 : mention.end;
    next = next.slice(0, mention.start) + next.slice(end);
  }
  const profilesById = new Map(options);
  const additions = recipients.flatMap((id) => {
    const agent = profilesById.get(id);
    return !retained.has(id) && agent ? [formatClubAgentMention(id, agent.name)] : [];
  });
  if (!additions.length) return next;
  return `${next}${next && !/\s$/u.test(next) ? " " : ""}${additions.join(" ")} `;
}

export function resolveClubMentions(text: string, options: ReadonlyArray<ClubMentionOption>) {
  const mentions = collectClubMentions(text, options);
  const profilesById = new Map(options);
  const recipients = new Set<string>();
  let missing = false;
  for (const mention of mentions) {
    if (profilesById.has(mention.id)) recipients.add(mention.id);
    else missing = true;
  }
  let publicText = text;
  for (const mention of mentions.filter(({ selected }) => selected).reverse()) {
    publicText =
      publicText.slice(0, mention.start) +
      `@${profilesById.get(mention.id)?.name ?? mention.name}` +
      publicText.slice(mention.end);
  }
  return { text: publicText, recipients: [...recipients], missing };
}

export function shouldHideClubComposerModelPicker(input: {
  readonly clubTaskMentionsEnabled: boolean;
  readonly recipients: ReadonlyArray<string>;
  readonly primaryAgentId: string | undefined;
}): boolean {
  if (!input.clubTaskMentionsEnabled) return false;
  return input.recipients.some((agentId) => agentId !== input.primaryAgentId);
}
