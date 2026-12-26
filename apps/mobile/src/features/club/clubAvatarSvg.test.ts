import { describe, expect, it } from "vite-plus/test";
import { MAX_CLUB_AVATAR_RAW_CHARS, resolveClubAvatarSvg } from "./clubAvatarSvg";

describe("resolveClubAvatarSvg", () => {
  it("unwraps pure portrait SVGs that embed a single base64 raster image", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 280"><image width="280" height="280" href="data:image/png;base64,AAAA"/></svg>';
    expect(resolveClubAvatarSvg(svg)).toEqual({
      kind: "raster",
      uri: "data:image/png;base64,AAAA",
    });
  });

  it("does not unwrap hybrid, multi-image, or text-overlay SVGs as portrait raster", () => {
    const withRect =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#eee"/><image width="100" height="100" href="data:image/png;base64,AAAA"/></svg>';
    const multiImage =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/><image href="data:image/png;base64,BBBB"/></svg>';
    const withText =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/><text>hi</text></svg>';
    expect(resolveClubAvatarSvg(withRect).kind).toBe("svg");
    expect(resolveClubAvatarSvg(multiImage).kind).toBe("svg");
    expect(resolveClubAvatarSvg(withText).kind).toBe("svg");
  });

  it("recursively inlines nested <use href>, preserves <g id> attributes including fill-rule/fill-opacity, and drops external <use> even without <defs>", () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
      "<!-- comment --><metadata><rdf:RDF>meta</rdf:RDF></metadata>",
      "<defs>",
      '<g id="eyes" fill="#111" fill-rule="evenodd" fill-opacity="0.8" transform="scale(1.2)"><circle cx="10" cy="10" r="3"/></g>',
      '<g id="head"><g class="wrap"><use transform="translate(5 6)" href="#eyes"/></g></g>',
      '<clipPath id="clip"><rect width="100" height="100"/></clipPath>',
      "</defs>",
      '<g clip-path="url(#clip)"><rect width="100" height="100" fill="#00000000"/>',
      '<use href="https://evil.example/a.svg#x"/>',
      '<use transform="translate(20 30)" href="#head"/></g></svg>',
    ].join("");

    const result = resolveClubAvatarSvg(svg);
    expect(result.kind).toBe("svg");
    if (result.kind !== "svg") return;
    expect(result.xml).not.toContain("<metadata");
    expect(result.xml).not.toContain("evil.example");
    expect(result.xml).not.toContain("#00000000");
    expect(result.xml).toContain('fill="none"');
    expect(result.xml).toContain('clip-path="url(#clip)"');
    expect(result.xml).toContain('transform="translate(20 30)"');
    expect(result.xml).toContain('transform="translate(5 6)"');
    expect(result.xml).toContain('transform="scale(1.2)"');
    expect(result.xml).toContain('fill="#111"');
    expect(result.xml).toContain('fill-rule="evenodd"');
    expect(result.xml).toContain('fill-opacity="0.8"');
    expect(result.xml).toContain('<circle cx="10" cy="10" r="3"/>');

    const noDefsExternal = resolveClubAvatarSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/a.svg#x"/></svg>',
    );
    expect(noDefsExternal.kind).toBe("svg");
    if (noDefsExternal.kind === "svg") {
      expect(noDefsExternal.xml).not.toContain("evil.example");
      expect(noDefsExternal.xml).not.toContain("<use");
    }
  });

  it("rejects oversized inputs and excessive <use> expansion counts", () => {
    expect(() => resolveClubAvatarSvg("a".repeat(MAX_CLUB_AVATAR_RAW_CHARS + 1))).toThrow(
      /size limit/i,
    );
    const uses = Array.from({ length: 70 }, () => '<use href="#a"/>').join("");
    const bomb = `<svg><defs><g id="a"><circle r="1"/></g></defs>${uses}</svg>`;
    expect(() => resolveClubAvatarSvg(bomb)).toThrow(/expansion limit/i);
  });
});
