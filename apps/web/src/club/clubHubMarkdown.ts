import { splitClubHubMentions as splitSharedClubHubMentions } from "@t3tools/client-runtime/club-hub-mentions";
import type { Parent, PhrasingContent, Root, Text } from "mdast";
import type { PluggableList, Transformer } from "unified";
import {
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  remarkEnableOrderedListNumbers,
} from "@t3tools/shared/markdownPipeline";

const SKIPPED = new Set(["link", "linkReference", "inlineCode", "code", "html"]);
const pluginCache = new Map<string, PluggableList>();

export const CLUB_HUB_USER_BASE_MARKDOWN_REMARK_PLUGINS: PluggableList = [
  ...CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  remarkEnableOrderedListNumbers,
];

const EMPTY_PLUGINS: PluggableList = [];

function splitClubHubMentions(
  value: string,
  mentionNames: ReadonlyArray<string>,
): PhrasingContent[] | null {
  const segments = splitSharedClubHubMentions(value, mentionNames);
  if (segments.length === 1 && !segments[0]!.mention) return null;
  return segments.map((segment) =>
    segment.mention
      ? {
          type: "emphasis",
          data: {
            hName: "span",
            hProperties: { className: ["club-tone-working", "font-medium"], dataClubMention: "" },
          },
          children: [{ type: "text", value: segment.text }],
        }
      : { type: "text", value: segment.text },
  );
}

function highlightMentions(node: Parent, mentionNames: ReadonlyArray<string>): void {
  const next: Parent["children"] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === "text") {
      const parts = splitClubHubMentions((child as Text).value, mentionNames);
      if (parts) {
        next.push(...parts);
        changed = true;
        continue;
      }
    } else if (!SKIPPED.has(child.type) && "children" in child) {
      highlightMentions(child, mentionNames);
    }
    next.push(child);
  }
  if (changed) node.children = next;
}

function cachedMentionPlugins(
  prefix: "u" | "a",
  base: PluggableList,
  mentionNames: ReadonlyArray<string>,
): PluggableList {
  const names = [...new Set(mentionNames.filter(Boolean))].sort();
  if (names.length === 0) return base;
  const key = `${prefix}:${names.join("\u0000")}`;
  const cached = pluginCache.get(key);
  if (cached !== undefined) return cached;
  const list: PluggableList = [
    ...base,
    (): Transformer<Root> => (tree) => highlightMentions(tree, names),
  ];
  if (pluginCache.size >= 128) pluginCache.delete(pluginCache.keys().next().value!);
  pluginCache.set(key, list);
  return list;
}

export const clubHubUserMarkdownRemarkPlugins = (mentionNames: ReadonlyArray<string>) =>
  cachedMentionPlugins("u", CLUB_HUB_USER_BASE_MARKDOWN_REMARK_PLUGINS, mentionNames);

export const clubHubAgentMarkdownRemarkPlugins = (mentionNames: ReadonlyArray<string>) =>
  cachedMentionPlugins("a", EMPTY_PLUGINS, mentionNames);
