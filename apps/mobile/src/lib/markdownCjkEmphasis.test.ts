import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithCjkEmphasis,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
} from "./markdownDocument";

interface Md4cAstNode {
  readonly type: string;
  readonly content?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly children?: ReadonlyArray<Md4cAstNode>;
}

type ParseMd4c = (markdown: string) => Md4cAstNode;

let parseWithNativeMd4c: ParseMd4c;

beforeAll(async () => {
  const wasmUrl = NodeURL.pathToFileURL(
    NodePath.resolve(
      import.meta.dirname,
      "../../node_modules/react-native-enriched-markdown/src/web/wasm/md4c.js",
    ),
  ).href;
  const wasmModule = (await import(/* @vite-ignore */ wasmUrl)) as {
    readonly default: () => Promise<{
      readonly cwrap: (
        name: string,
        returnType: string,
        argTypes: ReadonlyArray<string>,
      ) => (
        markdown: string,
        underline: number,
        latexMath: number,
        superscript: number,
        subscript: number,
        highlight: number,
        hardSoftBreaks: number,
        preserveBlankLines: number,
        admonitions: number,
        permissiveAutolinks: number,
        preserveWindowsPaths: number,
      ) => string;
    }>;
  };
  const instance = await wasmModule.default();
  const parse = instance.cwrap("parseMarkdown", "string", [
    "string",
    "number",
    "number",
    "number",
    "number",
    "number",
    "number",
    "number",
    "number",
    "number",
    "number",
  ]);
  parseWithNativeMd4c = (markdown) =>
    JSON.parse(parse(markdown, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1)) as Md4cAstNode;
});

function formatMd4cAst(node: Md4cAstNode): string {
  if (node.type === "Text") return (node.content ?? "").replaceAll("\u200b", "");
  if (node.type === "Code") {
    return `\`${(node.children ?? []).map(formatMd4cAst).join("")}\``;
  }
  const children = (node.children ?? []).map(formatMd4cAst).join("");
  if (node.type === "Strong") return `<strong>${children}</strong>`;
  if (node.type === "Emphasis") return `<em>${children}</em>`;
  if (node.type === "Link") return `[${children}](${node.attributes?.url ?? ""})`;
  return children;
}

function renderMobileMarkdown(markdown: string): string {
  const prepared = markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
  return formatMd4cAst(parseWithNativeMd4c(prepared));
}

describe("markdownWithCjkEmphasis (native md4c parity)", () => {
  it("renders CJK emphasis flanked by punctuation or inline code through native md4c", () => {
    expect(renderMobileMarkdown("这是**「重点」**内容")).toBe("这是<strong>「重点」</strong>内容");
    expect(renderMobileMarkdown("修改了**`foo.ts`**文件")).toBe(
      "修改了<strong>`foo.ts`</strong>文件",
    );
    expect(renderMobileMarkdown("修改了**`src/foo.ts`**文件")).toBe(
      "修改了<strong>[src/foo.ts](src/foo.ts)</strong>文件",
    );
    expect(renderMobileMarkdown("**通过。**下一步")).toBe("<strong>通过。</strong>下一步");
    expect(renderMobileMarkdown("确认**“通过”**后提交")).toBe("确认<strong>“通过”</strong>后提交");
    expect(renderMobileMarkdown("这是**—**破折号")).toBe("这是<strong>—</strong>破折号");
    expect(renderMobileMarkdown("这是***「重点」***内容")).toBe(
      "这是<em><strong>「重点」</strong></em>内容",
    );
    expect(renderMobileMarkdown("这是*「斜体」*示例")).toBe("这是<em>「斜体」</em>示例");
    expect(renderMobileMarkdown("这是**[链接](https://example.com)**内容")).toBe(
      "这是<strong>[链接](https://example.com)</strong>内容",
    );
    expect(renderMobileMarkdown("foo**「重点」**bar")).toBe("foo<strong>「重点」</strong>bar");
  });

  it("preserves pure CommonMark rules, code spans, and leaves standard emphasis untouched", () => {
    expect(markdownWithCjkEmphasis("**通过**")).toBe("**通过**");
    expect(renderMobileMarkdown("**通过**")).toBe("<strong>通过</strong>");

    expect(renderMobileMarkdown("a**“hi”**b")).toBe("a**“hi”**b");
    expect(renderMobileMarkdown("a**—**b")).toBe("a**—**b");
    expect(renderMobileMarkdown("a**…**b")).toBe("a**…**b");
    expect(renderMobileMarkdown("a*(b)*c")).toBe("a*(b)*c");
    expect(renderMobileMarkdown("foo_bar_baz")).toBe("foo_bar_baz");
    expect(renderMobileMarkdown("这是__「不改下划线」__内容")).toBe("这是__「不改下划线」__内容");

    expect(markdownWithCjkEmphasis("`这是**「重点」**内容`")).toBe("`这是**「重点」**内容`");
    expect(markdownWithCjkEmphasis("```\n这是**「重点」**内容\n```")).toBe(
      "```\n这是**「重点」**内容\n```",
    );
  });

  it("is idempotent and works on the file-embed rendering branch", () => {
    const once = markdownWithCjkEmphasis("这是**「重点」**内容");
    expect(markdownWithCjkEmphasis(once)).toBe(once);

    const content = markdownWithInlineFileLinks(
      markdownForNativeParsing("修改了**`src/foo.ts`**文件，查看**「重点」**"),
      ENRICHED_INLINE_FILE_LINK_REGEX,
    );
    const files = markdownWithFileEmbeds(content, () => null);
    const prepared = markdownWithCjkEmphasis(markdownWithTableBreaks(files.markdown));
    expect(formatMd4cAst(parseWithNativeMd4c(prepared))).toBe(
      "修改了<strong>[src/foo.ts](src/foo.ts)</strong>文件，查看<strong>「重点」</strong>",
    );
  });
});
