import { msg } from "gt-i18n";

import { clubDisplayLanguage } from "./clubDisplayLanguage.ts";
import { isAttachmentOnlyBootstrapPrompt } from "./composerContextReferences.ts";

// The provider needs the private file path. Chat, copying and forwarding only need the label.
export function displaySecretAttachments(text: string): string {
  if (!text.includes(" (saved in `")) return text;
  return text.replace(
    /^([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in `[^`\r\n]+[\\/]secrets[\\/]files[\\/][a-f0-9]{32}`; read it inside commands and never print it\)$/gm,
    "🔒 $1",
  );
}

// CommonMark 无法解析中文标点紧贴的 `**「...」**`，且服务端摘要按 240 字截断可能遗留未闭合标记。
export function stripClubMarkdownPreview(text: string): string {
  return (
    text
      // 已闭合围栏代码块
      .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
      // 被截断导致未闭合的围栏代码块开头
      .replace(/```[^\n]*\n?/g, "")
      // 图片与链接（含截断后未闭合的 URL）
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/!\[([^\]]*)\]\([^)]*$/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*$/g, "$1")
      // 行内代码（已闭合与截断未闭合）
      .replace(/`([^`]+)`/g, "$1")
      .replace(/`([^\s`][^`]*)$/g, "$1")
      // 标题与引用前缀
      .replace(/(^|\s)#{1,6}\s+/g, "$1")
      .replace(/(^|\n)\s*>\s?/g, "$1")
      // 粗体 / 删除线 / 斜体（兼容中文标点紧贴 `**「...」**`）
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/(?<![A-Za-z0-9_.])__([^_\n]+)__(?![A-Za-z0-9_.])/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, "$1")
      // 服务端 240 字截断遗留的未闭合 `**` / `~~`（避开 `2**8` 幂运算）
      .replace(/(?<![A-Za-z0-9])\*\*(?=\S)/g, "")
      .replace(/(?<=\S)\*\*$/g, "")
      .replace(/(?<![A-Za-z0-9])~~(?=\S)/g, "")
      .replace(/(?<=\S)~~$/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Conversation-list preview of a thread's latest message; attachment-only sends carry a hidden prompt. */
export function formatClubThreadMessagePreview(
  message: { readonly role: string; readonly text: string } | null | undefined,
  format: (text: string) => string = stripClubMarkdownPreview,
): string {
  if (!message?.text) return "";
  if (message.role === "user" && isAttachmentOnlyBootstrapPrompt(message.text)) {
    const { chinese, resolve } = clubDisplayLanguage();
    return chinese ? "[附件]" : resolve(msg("[Attachment]"));
  }
  return format(message.role === "user" ? displaySecretAttachments(message.text) : message.text);
}
