import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveTarCommand,
  fetchClubDesktopRelease,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("reads only a valid stable version from the Club desktop manifest", async () => {
    const signal = new AbortController().signal;
    await expect(
      fetchClubDesktopRelease("uat", signal, async (url, options) => {
        expect(url).toBe("https://github.com/axe-wu/club/releases/latest/download/latest-mac.yml");
        expect(options?.signal).toBe(signal);
        return new Response("version: 0.2.14\nfiles: []");
      }),
    ).resolves.toBe("0.2.14");
    for (const manifest of [
      "files: []",
      "version: 0.2.14-nightly",
      "version: 0.2.14\nversion: 0.2.15",
      "<html>Unavailable</html>",
    ]) {
      await expect(
        fetchClubDesktopRelease("production", signal, async () => new Response(manifest)),
      ).rejects.toThrow();
    }
  });
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
