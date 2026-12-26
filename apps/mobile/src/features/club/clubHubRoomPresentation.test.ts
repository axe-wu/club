import { describe, expect, it, vi } from "vite-plus/test";

const markdownDocument = vi.hoisted(() => ({ proseParses: 0 }));
vi.mock("../../lib/markdownDocument", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/markdownDocument")>();
  return {
    ...actual,
    mapMarkdownProse: (...args: Parameters<typeof actual.mapMarkdownProse>) => {
      markdownDocument.proseParses += 1;
      return actual.mapMarkdownProse(...args);
    },
  };
});

import {
  isHubMentionHref,
  linkHubMentionsInMarkdown,
  linkHubMentionsInMarkdownCached,
} from "./clubHubRoomPresentation";

describe("linkHubMentionsInMarkdown", () => {
  it("turns member mentions into mention links, escapes markdown syntax, and leaves code untouched", () => {
    const linked = linkHubMentionsInMarkdown("@乐迪 看下 `@乐迪` 和\n```\n@乐迪\n```", ["乐迪"]);
    expect(linked).toBe(
      "[@乐迪](club-hub-mention:%E4%B9%90%E8%BF%AA) 看下 `@乐迪` 和\n```\n@乐迪\n```",
    );
    expect(isHubMentionHref("club-hub-mention:%E4%B9%90%E8%BF%AA")).toBe(true);
    expect(isHubMentionHref("https://example.com")).toBe(false);
    const links = "[联系我们](mailto:ops@Ann.com) https://example.com/@Ann/issues\n\n    @Ann";
    expect(linkHubMentionsInMarkdown(links, ["Ann"])).toBe(links);
    expect(linkHubMentionsInMarkdown("@a_b] hi", ["a_b]"])).toBe(
      "[@a\\_b\\]](club-hub-mention:a_b%5D) hi",
    );
  });
  it("reuses the parsed result across re-renders that rebuild the member name list", () => {
    const text = "@乐迪 看下这个 `@乐迪`";
    const expected = linkHubMentionsInMarkdown(text, ["乐迪"]);
    markdownDocument.proseParses = 0;
    expect(linkHubMentionsInMarkdownCached(text, ["乐迪", "Ann"])).toBe(
      linkHubMentionsInMarkdown(text, ["乐迪", "Ann"]),
    );
    markdownDocument.proseParses = 0;
    expect(linkHubMentionsInMarkdownCached(text, ["乐迪"])).toBe(expected);
    expect(linkHubMentionsInMarkdownCached(text, ["乐迪"])).toBe(expected);
    expect(linkHubMentionsInMarkdownCached(text, ["乐迪"])).toBe(expected);
    expect(markdownDocument.proseParses).toBe(1);
    // 成员名变化后重新解析。
    expect(linkHubMentionsInMarkdownCached(text, ["Ann"])).toBe(text);
    expect(markdownDocument.proseParses).toBe(2);
  });
});
