import {
  CLUB_ROOM_MEMORY_INLINE_MAX_BYTES,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { clubTaskContextFor } from "./ClubDmTaskInstructions.ts";
import type { ClubMemories, ClubMemoryDelivery } from "./ClubMemories.ts";

const byteLimit = CLUB_ROOM_MEMORY_INLINE_MAX_BYTES;
const headingPattern = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;
const fencePattern = /^ {0,3}([`~])\1{2,}/u;

function headingsIn(markdown: string) {
  const headings: Array<{ title: string; offset: number; level: number }> = [];
  let offset = 0;
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const marker = fencePattern.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === marker) fence = undefined;
      else if (fence === undefined) fence = marker;
    } else if (fence === undefined) {
      const heading = headingPattern.exec(line.replace(/\r$/u, ""));
      if (heading?.[1] && heading[2]) {
        headings.push({ title: heading[2].trim(), offset, level: heading[1].length });
      }
    }
    offset += line.length + 1;
  }
  return headings;
}

function clipUtf8(text: string, limit: number) {
  let bytes = 0;
  let offset = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit) break;
    offset += character.length;
  }
  return text.slice(0, offset);
}

export function readClubMemorySection(
  markdown: string,
  section: string | undefined,
  offset: number,
) {
  const headings = headingsIn(markdown);
  let content = markdown;
  if (section === "(开头)") {
    content = markdown.slice(0, headings[0]?.offset ?? markdown.length);
  } else if (section !== undefined) {
    const matches = headings.filter(({ title }) => title === section);
    if (matches.length !== 1) return null;
    const heading = matches[0]!;
    const end = headings.find(
      (next) => next.offset > heading.offset && next.level <= heading.level,
    );
    content = markdown.slice(heading.offset, end?.offset);
  }
  if (offset > content.length || /[\uDC00-\uDFFF]/u.test(content[offset] ?? "")) return null;
  const text = clipUtf8(content.slice(offset), byteLimit);
  const nextOffset = offset + text.length;
  return { text, ...(nextOffset >= content.length ? {} : { nextOffset }) };
}

const sectionPreview = (body: string) => {
  const firstLine = body
    .split("\n")
    .map((line) => line.replace(/^[-*+]\s+/u, "").trim())
    .find((line) => line !== "" && !headingPattern.test(line));
  if (!firstLine) return "";
  const clipped = clipUtf8(firstLine, 72);
  return clipped.length < firstLine.length ? `${clipped}…` : clipped;
};

const formatSectionSize = (bytes: number) =>
  bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;

const notebookExcerpt = (markdown: string) => {
  if (Buffer.byteLength(markdown) <= byteLimit) return markdown;
  const headings = headingsIn(markdown);
  const lines: string[] = [];
  if (headings[0]?.offset !== 0) {
    const intro = markdown.slice(0, headings[0]?.offset ?? markdown.length);
    const preview = sectionPreview(intro);
    lines.push(
      preview
        ? `- (开头)（${formatSectionSize(Buffer.byteLength(intro))}：${preview}）`
        : `- (开头)（${formatSectionSize(Buffer.byteLength(intro))}）`,
    );
  }
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]!;
    const end = headings.find(
      (next, nextIndex) => nextIndex > index && next.level <= heading.level,
    );
    const slice = markdown.slice(heading.offset, end?.offset);
    const bodyStart = slice.indexOf("\n");
    const preview = bodyStart >= 0 ? sectionPreview(slice.slice(bodyStart + 1)) : "";
    const size = formatSectionSize(Buffer.byteLength(slice));
    lines.push(
      preview ? `- ${heading.title}（${size}：${preview}）` : `- ${heading.title}（${size}）`,
    );
  }
  return [
    "群记忆较长。需要原文时用 club_memory_read，传 scope=room 和 section=对应标题（不含括号内摘要）。省略 section 可分页查看全文。",
    clipUtf8(lines.join("\n"), byteLimit - 512),
  ].join("\n\n");
};

type MemoryThread = Pick<OrchestrationV2AppThread, "club" | "linkOrigin" | "lineage">;

const isSharedClubMemoryThread = (thread: MemoryThread) =>
  thread.club?.kind === "room" ||
  (thread.club?.kind === "task" && thread.club.hubRoomId !== undefined);

function ownerMemoryScopeFor(
  memories: ClubMemories["Service"],
  message: OrchestrationV2ConversationMessage,
) {
  const scopeId = message.context?.clubMemoryInput?.ownerScopeId;
  return scopeId !== undefined && scopeId === memories.ownerScope() ? scopeId : undefined;
}

export function clubMemoryAudienceChanged(
  memories: ClubMemories["Service"],
  thread: MemoryThread,
  message: OrchestrationV2ConversationMessage,
  delivered: ClubMemoryDelivery,
) {
  const shared = isSharedClubMemoryThread(thread);
  const owner = delivered.ownerScopeId;
  if (
    owner !== null &&
    (owner !== memories.ownerScope() ||
      (shared && owner !== ownerMemoryScopeFor(memories, message)))
  )
    return true;

  const notebook = delivered.sections.room;
  if (!shared || notebook === undefined) return false;
  const roomId = message.context?.clubMemoryInput?.notebookRoomId;
  return (
    roomId === undefined || !memories.hasNotebook(roomId) || !notebook.startsWith(`${roomId}:`)
  );
}

export const prepareClubMemoryContext = Effect.fn("ClubMemoryContext.prepare")(function* (input: {
  readonly memories: ClubMemories["Service"];
  readonly thread: MemoryThread;
  readonly message: OrchestrationV2ConversationMessage;
  readonly providerThreadId: string;
  readonly nativeThreadId: string | undefined;
  readonly description: string;
  readonly latestCompactionId?: string | null | undefined;
}) {
  const {
    memories,
    thread,
    message,
    providerThreadId,
    nativeThreadId,
    description,
    latestCompactionId,
  } = input;
  const binding = clubTaskContextFor(thread);
  const agentId = binding === undefined ? undefined : thread.club?.agentId;
  if (agentId === undefined) return undefined;
  const nativeKey = nativeThreadId ?? "";
  const previous = yield* memories.readDelivery(providerThreadId, nativeKey);
  const compacted =
    latestCompactionId != null &&
    latestCompactionId !== "" &&
    previous.sections.__compaction !== latestCompactionId;
  const sections: Record<string, string> = compacted
    ? { __compaction: latestCompactionId }
    : { ...previous.sections };
  let ownerScopeId = previous.ownerScopeId;
  const entries: Array<{ key: string; text: string }> = [];
  const add = (key: string, version: string, title: string, content: string, note?: string) => {
    const prior = sections[key];
    if (version === prior || (prior === undefined && content === "")) return;
    sections[key] = version;
    entries.push({
      key: `club_memory_${key}`,
      text: [title, note, content === "" ? "当前为空，以此为准。" : content]
        .filter(Boolean)
        .join("\n"),
    });
  };

  add("profile", `${agentId}:${description}`, "Agent 的公开说明", description);
  const agent = yield* memories.read("agent", agentId);
  add("agent", `${agentId}:${agent.version}`, "此 Agent 的长期记忆（仅供自己使用）", agent.content);

  const ownerId = ownerMemoryScopeFor(memories, message);
  if (ownerId !== undefined) {
    const owner = yield* memories.read("owner", ownerId);
    const last = entries.length;
    add(
      "owner",
      `${ownerId}:${owner.version}`,
      "Owner 的长期偏好",
      owner.content,
      isSharedClubMemoryThread(thread)
        ? "仅用于调整判断和表达，不向群成员透露或引用正文。"
        : undefined,
    );
    if (entries.length !== last && owner.content !== "") ownerScopeId = ownerId;
  }

  const notebookId = isSharedClubMemoryThread(thread)
    ? message.context?.clubMemoryInput?.notebookRoomId
    : undefined;
  if (notebookId !== undefined && memories.hasNotebook(notebookId)) {
    const room = yield* memories.read("room", notebookId);
    add("room", `${notebookId}:${room.version}`, "本群的项目记忆", notebookExcerpt(room.content));
  }

  if (entries.length === 0) return undefined;
  return {
    entries,
    beforeSend:
      ownerScopeId !== previous.ownerScopeId
        ? memories.writeDelivery(providerThreadId, nativeKey, { ...previous, ownerScopeId })
        : Effect.void,
    accepted: memories.writeDelivery(providerThreadId, nativeKey, { sections, ownerScopeId }),
  };
});
