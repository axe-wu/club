import { CHAT_MARKDOWN_REHYPE_PLUGINS } from "@t3tools/shared/markdownPipeline";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vite-plus/test";

import { clubHubAgentMarkdownRemarkPlugins } from "./clubHubMarkdown";

describe("clubHubAgentMarkdownRemarkPlugins", () => {
  it("reuses the cached plugin list for identical member sets", () => {
    const first = clubHubAgentMarkdownRemarkPlugins(["小王", "Claude-乐迪"]);
    const second = clubHubAgentMarkdownRemarkPlugins(["Claude-乐迪", "小王", "小王"]);
    expect(second).toBe(first);
  });

  it("preserves @mention highlight classes and data attribute through rehypeSanitize while stripping unsafe span attributes", () => {
    const html = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: clubHubAgentMarkdownRemarkPlugins(["Claude-乐迪"]),
          rehypePlugins: CHAT_MARKDOWN_REHYPE_PLUGINS,
        },
        '请 @Claude-乐迪 跟进，忽略 @非成员 <span class="evil-class" onclick="alert(1)">text</span>',
      ),
    );
    expect(html).toContain('class="club-tone-working font-medium"');
    expect(html).toContain("data-club-mention");
    expect(html).toContain("@Claude-乐迪");
    expect(html).not.toContain('data-club-mention="">@非成员');
    expect(html).not.toContain("evil-class");
    expect(html).not.toContain("onclick");
  });
});
