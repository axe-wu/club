import { describe, expect, it } from "vite-plus/test";

import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "./composerContextReferences.ts";
import { formatClubThreadMessagePreview, stripClubMarkdownPreview } from "./clubMessagePreview.ts";

describe("stripClubMarkdownPreview", () => {
  it("清洗常见 Markdown 标题、粗体、链接与行内代码", () => {
    expect(
      stripClubMarkdownPreview(
        "## Club 桌面端上线前本地验收清单 **状态: 待执行。** 查看 [文档](https://example.com) 与 `pnpm test`",
      ),
    ).toBe("Club 桌面端上线前本地验收清单 状态: 待执行。 查看 文档 与 pnpm test");
  });

  it("清洗中文标点紧贴的粗体标记（CommonMark flanking 无法解析的场景）", () => {
    expect(stripClubMarkdownPreview("我的建议是**「档案写清楚」**，然后再推进。")).toBe(
      "我的建议是「档案写清楚」，然后再推进。",
    );
    expect(stripClubMarkdownPreview("已定位**（根因）**并准备修复")).toBe(
      "已定位（根因）并准备修复",
    );
  });

  it("清洗因摘要截断导致的未闭合粗体、删除线、行内代码与围栏代码块", () => {
    expect(
      stripClubMarkdownPreview("我会用 `think` 先梳理根因，重点是**先定位侧边栏条件渲染"),
    ).toBe("我会用 think 先梳理根因，重点是先定位侧边栏条件渲染");
    expect(stripClubMarkdownPreview("我会用 `think")).toBe("我会用 think");
    expect(stripClubMarkdownPreview("```ts\nconst ok = true")).toBe("const ok = true");
    expect(stripClubMarkdownPreview("查看 [设计文档](https://example.com/long-url")).toBe(
      "查看 设计文档",
    );
    expect(stripClubMarkdownPreview("准备移除 ~~旧逻辑")).toBe("准备移除 旧逻辑");
  });

  it("保留普通算术表达式与下划线标识符", () => {
    expect(stripClubMarkdownPreview("2**8 = 256 且 a * b = c")).toBe("2**8 = 256 且 a * b = c");
    expect(stripClubMarkdownPreview("修改 __init__.py 和 foo_bar")).toBe(
      "修改 __init__.py 和 foo_bar",
    );
  });
});

describe("formatClubThreadMessagePreview", () => {
  it("labels an attachment-only send instead of previewing its hidden prompt", () => {
    expect(
      formatClubThreadMessagePreview({ role: "user", text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT }),
    ).toBe("[附件]");
    expect(
      formatClubThreadMessagePreview({
        role: "user",
        text: `Ultrathink: ${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
      }),
    ).toBe("[附件]");
  });

  it("formats real message text and treats missing text as no preview", () => {
    expect(formatClubThreadMessagePreview({ role: "assistant", text: "**完成**了" })).toBe(
      "完成了",
    );
    expect(formatClubThreadMessagePreview({ role: "user", text: "看图" }, (t) => `<${t}>`)).toBe(
      "<看图>",
    );
    expect(formatClubThreadMessagePreview(null)).toBe("");
  });
});
