import { describe, expect, it } from "@effect/vitest";

import {
  ancestorsWithin,
  buildOutreachSandboxProfile,
  OUTREACH_DENIED_ROOTS,
  OutreachSandboxProfileError,
  runtimeInstallRoot,
  shebangInterpreter,
} from "./OutreachSandboxProfile.ts";

describe("OutreachSandboxProfile", () => {
  it("lists every ancestor between a denied root and an allowed path", () => {
    expect(ancestorsWithin("/Users/a", "/Users/a/.local/share/claude/versions")).toEqual([
      "/Users/a",
      "/Users/a/.local",
      "/Users/a/.local/share",
      "/Users/a/.local/share/claude",
    ]);
    expect(ancestorsWithin("/Users/a", "/opt/homebrew/bin")).toEqual([]);
    expect(ancestorsWithin("/Users/a", "/Users/a")).toEqual([]);
    expect(ancestorsWithin("/Users/a", "/Users/ab/x")).toEqual([]);
  });

  const profile = buildOutreachSandboxProfile({
    home: "/Users/a/",
    read: ["/Users/a/.local/share/claude/versions"],
    readFiles: ["/Users/a/.config/x.json"],
    readWrite: ["/private/var/folders/t/u/T/club-outreach-x/work", "/Users/a/.claude"],
    readWritePrefixes: ["/Users/a/.claude.json"],
    denyRead: ["/Users/a/.claude/projects"],
  });
  const lines = profile.trim().split("\n");

  it("denies the home, all users, volumes and the per-user temp area before any allowance", () => {
    expect(lines[0]).toBe("(version 1)");
    expect(lines[1]).toBe("(allow default)");
    expect(OUTREACH_DENIED_ROOTS).toEqual(["/Users", "/Volumes", "/private/var/folders"]);
    expect(lines[2]).toBe(
      '(deny file-read* file-write* (subpath "/Users/a") (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders"))',
    );
    // A home outside /Users is denied as its own root.
    expect(
      buildOutreachSandboxProfile({ home: "/var/root", read: [], readWrite: [] }).split("\n")[2],
    ).toContain('(subpath "/var/root") (subpath "/Users")');
  });

  it("closes loopback but keeps the public network", () => {
    expect(lines[3]).toBe('(deny network-outbound (remote ip "localhost:*"))');
    expect(profile).not.toMatch(/deny network\*|deny network-outbound \(remote ip "\*/u);
  });

  it("re-allows only the ancestors' metadata, install, login and the per-call directory", () => {
    const metadata = lines[4]!;
    for (const ancestor of [
      "/Users",
      "/Users/a",
      "/Users/a/.local/share/claude",
      "/Users/a/.claude.json",
      "/Users/a/.config",
      "/private/var/folders",
      "/private/var/folders/t/u/T",
      "/private/var/folders/t/u/T/club-outreach-x",
    ]) {
      expect(metadata).toContain(`(literal "${ancestor}")`);
    }
    expect(metadata.startsWith("(allow file-read-metadata ")).toBe(true);
    expect(metadata).not.toContain("(subpath");
    expect(lines[5]).toBe(
      '(allow file-read* (subpath "/Users/a/.local/share/claude/versions") (literal "/Users/a/.config/x.json"))',
    );
    expect(lines[6]).toBe(
      '(allow file-read* file-write* (subpath "/private/var/folders/t/u/T/club-outreach-x/work") (subpath "/Users/a/.claude") (regex #"^/Users/a/\\.claude\\.json.*"))',
    );
    expect(lines.at(-1)).toBe(
      '(deny file-read* file-write* (subpath "/Users/a/.claude/projects"))',
    );
    // Nothing else in the temp area or other users' homes is reopened.
    expect(profile).not.toContain('(subpath "/private/var/folders/t")');
    expect(profile).not.toContain('(subpath "/Users/Shared")');
  });

  it("rejects paths that could break out of a seatbelt string", () => {
    for (const bad of ['/Users/a/x"y', "relative/path", "/Users/a/x\\y", "/Users/a/x\ny"]) {
      expect(() =>
        buildOutreachSandboxProfile({ home: "/Users/a", read: [bad], readWrite: [] }),
      ).toThrow(OutreachSandboxProfileError);
    }
  });

  it("finds the install root of npm and standalone runtimes", () => {
    expect(runtimeInstallRoot("/Users/a/.local/lib/node_modules/@openai/codex/bin/codex.js")).toBe(
      "/Users/a/.local/lib/node_modules/@openai",
    );
    expect(runtimeInstallRoot("/usr/local/lib/node_modules/opencode/bin/oc")).toBe(
      "/usr/local/lib/node_modules/opencode",
    );
    expect(runtimeInstallRoot("/Users/a/.local/share/claude/versions/2.1.336")).toBe(
      "/Users/a/.local/share/claude/versions",
    );
    expect(
      runtimeInstallRoot("/Applications/Example Agent.app/Contents/MacOS/example-agent"),
    ).toBe("/Applications/Example Agent.app");
  });

  it("reads shebang interpreters", () => {
    expect(shebangInterpreter("#!/usr/bin/env node")).toEqual({ command: "node", onPath: true });
    expect(shebangInterpreter("#!/usr/bin/env -S node --no-warnings")).toEqual({
      command: "node",
      onPath: true,
    });
    expect(shebangInterpreter("#!/usr/local/bin/node")).toEqual({
      command: "/usr/local/bin/node",
      onPath: false,
    });
    expect(shebangInterpreter("\u007fELF")).toBeUndefined();
  });

  it("confines lease writes, opens only listed loopback ports and closes the keychain", () => {
    const lease = buildOutreachSandboxProfile({
      home: "/Users/a",
      read: [],
      readWrite: ["/Users/a/ClubLeases/l1/workspace"],
      confineWrites: true,
      loopbackPorts: [4100, 4101],
      denyKeychain: true,
    });
    const leaseLines = lease.trim().split("\n");
    const denyAllWrites = leaseLines.indexOf('(deny file-write* (subpath "/"))');
    const allowLease = leaseLines.findIndex((line) =>
      line.startsWith('(allow file-read* file-write* (subpath "/Users/a/ClubLeases/l1/workspace")'),
    );
    expect(denyAllWrites).toBeGreaterThan(1);
    // Seatbelt applies the last matching rule: the lease allowance must come after the global deny.
    expect(allowLease).toBeGreaterThan(denyAllWrites);
    expect(lease).toContain(
      '(allow network-outbound (remote ip "localhost:4100") (remote ip "localhost:4101"))',
    );
    expect(lease).toContain('(global-name "com.apple.SecurityServer")');
    expect(lease).toContain('(literal "/Users/a/ClubLeases/l1")');
    expect(() =>
      buildOutreachSandboxProfile({
        home: "/Users/a",
        read: [],
        readWrite: [],
        loopbackPorts: [0],
      }),
    ).toThrow(OutreachSandboxProfileError);
    // Outreach profiles are unchanged without the lease options.
    expect(profile).not.toContain('(deny file-write* (subpath "/"))');
    expect(profile).not.toContain("mach-lookup");
  });
});
