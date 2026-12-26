import { describe, expect, it } from "vite-plus/test";

import { extractPreviewableSvg } from "./MarkdownSvgCodeBlock.logic";

describe("extractPreviewableSvg", () => {
  it("normalizes standalone TSX SVG snippets with static JSX attributes", () => {
    const snippet = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M5 9H16"/></svg>`;
    const result = extractPreviewableSvg(snippet, "tsx");

    expect(result).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9H16"/></svg>`,
    );
  });

  it("accepts plain svg fences and rejects dynamic JSX or non-SVG blocks", () => {
    const plain = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>`;
    expect(extractPreviewableSvg(plain, "svg")).toBe(plain);

    expect(
      extractPreviewableSvg(`<svg {...props} viewBox="0 0 24 24"><path d="M0 0"/></svg>`, "tsx"),
    ).toBeNull();
    expect(extractPreviewableSvg(`export function Icon() { return <svg />; }`, "tsx")).toBeNull();
    expect(extractPreviewableSvg(plain, "bash")).toBeNull();
  });
});
