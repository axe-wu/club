import { describe, expect, it } from "vite-plus/test";
import { authoredImageSizeStyle } from "./ChatMarkdownMedia";

describe("authoredImageSizeStyle", () => {
  it("caps definite image width without % so shrink-0 flex tiles keep their capped intrinsic width", () => {
    const style = authoredImageSizeStyle(2000, 1462, 8.5);
    expect(style).toEqual({
      width: `min(2000px, 30rem, ${(8.5 * 2000) / 1462}rem)`,
      height: "auto",
      aspectRatio: "2000 / 1462",
      maxWidth: "100%",
    });
    expect(String(style?.width)).not.toContain("%");
  });

  it("uses default 30rem height bound when maxHeightRem is omitted", () => {
    const style = authoredImageSizeStyle("1200px", "800px");
    expect(style).toEqual({
      width: "min(1200px, 30rem, 45rem)",
      height: "auto",
      aspectRatio: "1200 / 800",
      maxWidth: "100%",
    });
  });

  it("handles width-only, height-only, and invalid dimensions", () => {
    expect(authoredImageSizeStyle(640, undefined)).toEqual({
      maxWidth: "min(100%, 30rem, 640px)",
    });
    expect(authoredImageSizeStyle(undefined, 240)).toEqual({
      maxHeight: "min(30rem, 240px)",
    });
    expect(authoredImageSizeStyle(undefined, undefined)).toBeUndefined();
    expect(authoredImageSizeStyle(0, -10)).toBeUndefined();
  });
});
