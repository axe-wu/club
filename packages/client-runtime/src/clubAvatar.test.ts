import { describe, expect, it } from "vite-plus/test";

import { clubAvatarInitial, normalizeBuiltinClubAvatarPath } from "./clubAvatar.ts";

describe("clubAvatar", () => {
  it("extracts surrogate-pair-safe uppercase initials with fallback", () => {
    expect(clubAvatarInitial("  alice ")).toBe("A");
    expect(clubAvatarInitial("🎉派对")).toBe("🎉");
    expect(clubAvatarInitial("🚀")).toBe("🚀");
    expect(clubAvatarInitial("   ", "?")).toBe("?");
    expect(clubAvatarInitial(null)).toBe("");
  });

  it("normalizes /avatars/v1/ and /api/hub/avatars/v1/ builtin paths and rejects external URLs", () => {
    expect(normalizeBuiltinClubAvatarPath("/avatars/v1/clay/clay-01.svg")).toBe(
      "/avatars/v1/clay/clay-01.svg",
    );
    expect(normalizeBuiltinClubAvatarPath(" /api/hub/avatars/v1/clay/clay-01.svg ")).toBe(
      "/avatars/v1/clay/clay-01.svg",
    );
    expect(normalizeBuiltinClubAvatarPath("https://example.com/a.png")).toBeNull();
    expect(normalizeBuiltinClubAvatarPath("")).toBeNull();
  });
});
