import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate, truncateMiddleText } from "./middleTruncate.ts";

describe("中间省略", () => {
  it("兼容 Web 的数字尾长和默认分割", () => {
    expect(splitForMiddleTruncate("a-very-long-name.css", 4)).toEqual({
      head: "a-very-long-name",
      tail: ".css",
    });
    expect(splitForMiddleTruncate("some/long/folder/filename.ts")?.tail).toBe("filename.ts");
    expect(splitForMiddleTruncate("short")).toBeNull();
  });

  it("保留文件扩展名、版本和变体", () => {
    expect(truncateMiddleText("design-system-theme-light.css", 19, { kind: "filename" })).toBe(
      "design-sy…light.css",
    );
    expect(truncateMiddleText("report-2025-revised-v2.3.pdf", 19, { kind: "filename" })).toBe(
      "report-202…v2.3.pdf",
    );
    expect(truncateMiddleText("deployment-archive.tar.gz", 8, { kind: "filename" })).toBe(
      "….tar.gz",
    );
    expect(truncateMiddleText("deployment-archive.tar.gz", 4, { kind: "filename" })).toBe("….gz");
    expect(truncateMiddleText("deployment-archive.tar.gz", 1, { kind: "filename" })).toBe("…");
    expect(truncateMiddleText("deployment-archive.tar.gz", 0, { kind: "filename" })).toBe("");
  });

  it.each([
    ["~/projects/unnecessarily-long/src/file.ts:12:4", "~/projects/…file.ts:12:4"],
    ["C:\\repo\\unnecessarily-long\\src\\file.ts:12:4", "C:\\repo\\unne…file.ts:12:4"],
    ["\\\\host\\share\\unnecessarily-long\\src\\file.ts", "\\\\host\\share\\un…file.ts"],
    ["relative/unnecessarily-long/src/file.ts", "relative/unnece…file.ts"],
  ])("保留路径前缀和末级文件 %s", (value, expected) => {
    expect(truncateMiddleText(value, Array.from(expected).length, { kind: "path" })).toBe(expected);
  });

  it("保留主机、端口和 PR 或 Issue 标识，省略 URL 查询串", () => {
    expect(
      truncateMiddleText("https://git.test:8080/org/repo/pull/123?long=query#fragment", 34, {
        kind: "url",
      }),
    ).toBe("https://git.test:8080/…pull/123");
    const longHost = truncateMiddleText(
      "https://a-very-long-subdomain.example.test/org/repo/issues/456?long=query",
      24,
      { kind: "url" },
    );
    expect(longHost).toMatch(/^a-very-long.*…issues\/456$/);
    expect(Array.from(longHost)).toHaveLength(24);
    expect(
      truncateMiddleText("https://x.test/a?veryLongQueryString=yes", 22, { kind: "url" }),
    ).toBe("https://x.test/a…");
  });

  it("按码点计数，不拆代理对", () => {
    expect(truncateMiddleText("🧪设计系统资源.css", 7, { kind: "filename" })).toBe("🧪设….css");
    expect(truncateMiddleText("短名.ts", 9, { kind: "filename" })).toBe("短名.ts");
  });
});
