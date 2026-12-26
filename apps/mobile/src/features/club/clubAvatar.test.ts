import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/session", () => ({
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("./clubHubEnvironment", () => ({
  getClubHubEnvironment: () => ({ hubUrl: "https://club.example" }),
}));
vi.mock("./clubAccountAuth", () => ({
  configuredClubHubUrl: () => "https://club.example",
}));

import { isAllowedDataAvatarUri, resolveClubHubApiBuiltinAvatarUri } from "./clubAvatar";

describe("clubAvatar", () => {
  it("放行安全的位图 data URI 头像、拦截 SVG/超长数据并拼接 /api/hub/ 内置头像路径", () => {
    expect(
      isAllowedDataAvatarUri(
        "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      ),
    ).toBe(true);
    expect(isAllowedDataAvatarUri("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isAllowedDataAvatarUri("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
    expect(isAllowedDataAvatarUri("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false);
    expect(isAllowedDataAvatarUri("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    expect(isAllowedDataAvatarUri(`data:image/webp;base64,${"A".repeat(600_000)}`)).toBe(false);
    expect(
      resolveClubHubApiBuiltinAvatarUri(
        "/api/hub/avatars/v1/clay/clay-01.svg",
        "https://club.example",
      ),
    ).toBe("https://club.example/api/hub/avatars/v1/clay/clay-01.svg");
  });
});
