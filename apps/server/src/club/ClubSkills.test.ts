// @effect-diagnostics nodeBuiltinImport:off -- Uses node:fs/promises, node:os, node:path, and node:zlib to craft real filesystem and ZIP security fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type { ServerProviderSkill } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  enrichProviderSkillsUpdatedAt,
  installSkillArchive,
  isExcludedSkillSegment,
  isPathWithinDiscoveredSkills,
  packageSkillDirectory,
  readSkillDetail,
} from "./ClubSkills.ts";
import { decodeSkillZip, encodeSkillZip } from "./ClubSkillZip.ts";

/** Craft a raw ZIP archive with arbitrary unchecked path & external unix attributes for security tests. */
function buildRawZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly unixMode?: number;
    readonly corruptCrc?: boolean;
  }>,
): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const crc = (NodeZlib.crc32(entry.bytes) >>> 0) ^ (entry.corruptCrc ? 0x12345678 : 0);
    const deflated = NodeZlib.deflateRawSync(entry.bytes);
    const local = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, deflated.byteLength, true);
    lv.setUint32(22, entry.bytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    locals.push(local, deflated);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, deflated.byteLength, true);
    cv.setUint32(24, entry.bytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, ((entry.unixMode ?? 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.byteLength + deflated.byteLength;
  }

  let centralSize = 0;
  for (const chunk of centrals) centralSize += chunk.byteLength;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const c of [...locals, ...centrals, eocd]) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

describe("ClubSkills packaging, installation & security boundaries", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "club-skills-test-"));
  });

  afterEach(async () => {
    await NodeFSP.rm(tmpDir, { recursive: true, force: true });
  });

  it("excludes hidden files, .git, .env, node_modules, key files, and symlinks when packaging", async () => {
    const skillDir = NodePath.join(tmpDir, "source", "release-check");
    const outsideSecret = NodePath.join(tmpDir, "outside-secret.txt");
    await NodeFSP.writeFile(outsideSecret, "TOP_SECRET_DATA");
    await NodeFSP.mkdir(NodePath.join(skillDir, "scripts"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(skillDir, ".git"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(skillDir, "node_modules", "evil"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: release-check\ndescription: Verify release gates\n---\n\n# Release Check\n",
    );
    await NodeFSP.writeFile(NodePath.join(skillDir, "scripts", "check.sh"), "#!/bin/sh\necho ok\n");
    await NodeFSP.writeFile(NodePath.join(skillDir, ".env"), "API_KEY=secret123\n");
    await NodeFSP.writeFile(NodePath.join(skillDir, ".env.local"), "TOKEN=secret456\n");
    await NodeFSP.writeFile(NodePath.join(skillDir, ".git", "config"), "[core]\n");
    await NodeFSP.writeFile(NodePath.join(skillDir, "id_rsa"), "PRIVATE KEY");
    await NodeFSP.writeFile(NodePath.join(skillDir, "server.pem"), "CERT");
    await NodeFSP.writeFile(NodePath.join(skillDir, "credentials.json"), "{}");
    await NodeFSP.writeFile(NodePath.join(skillDir, "node_modules", "evil", "index.js"), "");
    await NodeFSP.symlink(outsideSecret, NodePath.join(skillDir, "escape-link.txt"));

    const packaged = await packageSkillDirectory({
      path: NodePath.join(skillDir, "SKILL.md"),
    });

    expect(packaged.skillName).toBe("release-check");
    expect(packaged.description).toBe("Verify release gates");
    expect(packaged.archiveName).toBe("release-check.skill.zip");
    expect(packaged.files).toEqual(["SKILL.md", "scripts/check.sh"]);
    expect(packaged.fileCount).toBe(2);

    const decoded = decodeSkillZip(new Uint8Array(Buffer.from(packaged.archiveBase64, "base64")));
    expect(decoded.map((entry) => entry.path)).toEqual(["SKILL.md", "scripts/check.sh"]);

    const detail = await readSkillDetail({ path: NodePath.join(skillDir, "SKILL.md") });
    expect(detail.files).toEqual(["SKILL.md", "scripts/check.sh"]);
    expect(detail.markdown).toContain("# Release Check");
    expect(detail.updatedAt).toBeTruthy();
  });

  it("handles fresh install and conflict modes (ask / skip / rename / overwrite)", async () => {
    const skillDir = NodePath.join(tmpDir, "source", "hello-skill");
    const installRoot = NodePath.join(tmpDir, "installed");
    await NodeFSP.mkdir(skillDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: hello-skill\ndescription: v1\n---\n\nVersion 1\n",
    );
    const v1 = await packageSkillDirectory({ path: skillDir });

    const first = await installSkillArchive(
      { archiveBase64: v1.archiveBase64, skillName: v1.skillName },
      { installRoot, mirrorClaudeRoot: null },
    );
    expect(first.status).toBe("installed");
    expect(first.slug).toBe("hello-skill");
    expect(await NodeFSP.readFile(NodePath.join(first.targetDir, "SKILL.md"), "utf8")).toContain(
      "Version 1",
    );

    // Update skill to v2 and verify conflict flows.
    await NodeFSP.writeFile(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: hello-skill\ndescription: v2\n---\n\nVersion 2\n",
    );
    const v2 = await packageSkillDirectory({ path: skillDir });

    const asked = await installSkillArchive(
      { archiveBase64: v2.archiveBase64, skillName: v2.skillName, conflictResolution: "ask" },
      { installRoot, mirrorClaudeRoot: null },
    );
    expect(asked.status).toBe("conflict");
    expect(asked.existingSlug).toBe("hello-skill");
    expect(asked.suggestedSlug).toBe("hello-skill-2");
    expect(await NodeFSP.readFile(NodePath.join(first.targetDir, "SKILL.md"), "utf8")).toContain(
      "Version 1",
    );

    const skipped = await installSkillArchive(
      { archiveBase64: v2.archiveBase64, skillName: v2.skillName, conflictResolution: "skip" },
      { installRoot, mirrorClaudeRoot: null },
    );
    expect(skipped.status).toBe("skipped");

    const renamed = await installSkillArchive(
      { archiveBase64: v2.archiveBase64, skillName: v2.skillName, conflictResolution: "rename" },
      { installRoot, mirrorClaudeRoot: null },
    );
    expect(renamed.status).toBe("installed");
    expect(renamed.slug).toBe("hello-skill-2");
    expect(await NodeFSP.readFile(NodePath.join(renamed.targetDir, "SKILL.md"), "utf8")).toContain(
      "Version 2",
    );

    const overwritten = await installSkillArchive(
      { archiveBase64: v2.archiveBase64, skillName: v2.skillName, conflictResolution: "overwrite" },
      { installRoot, mirrorClaudeRoot: null },
    );
    expect(overwritten.status).toBe("installed");
    expect(overwritten.slug).toBe("hello-skill");
    expect(await NodeFSP.readFile(NodePath.join(first.targetDir, "SKILL.md"), "utf8")).toContain(
      "Version 2",
    );
  });

  it("blocks path traversal, symlinks, hidden/sensitive files, CRC tampering, and zip bombs", async () => {
    const installRoot = NodePath.join(tmpDir, "safe-install");
    const validMd = new TextEncoder().encode("---\nname: evil\n---\n");

    const traversalArchive = buildRawZip([
      { name: "SKILL.md", bytes: validMd },
      { name: "../escaped.txt", bytes: new TextEncoder().encode("pwn") },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(traversalArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/非法路径/);

    const absoluteArchive = buildRawZip([
      { name: "SKILL.md", bytes: validMd },
      { name: "/etc/passwd", bytes: new TextEncoder().encode("pwn") },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(absoluteArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/非法路径/);

    const symlinkArchive = buildRawZip([
      { name: "SKILL.md", bytes: validMd },
      { name: "link.txt", bytes: new TextEncoder().encode("/etc/passwd"), unixMode: 0o120777 },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(symlinkArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/符号链接/);

    const hiddenFileArchive = buildRawZip([
      { name: "SKILL.md", bytes: validMd },
      { name: ".env", bytes: new TextEncoder().encode("SECRET=1") },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(hiddenFileArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/非法路径/);

    const sensitiveFileArchive = encodeSkillZip([
      { path: "SKILL.md", bytes: validMd },
      { path: "private.key", bytes: new TextEncoder().encode("KEY") },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(sensitiveFileArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/受限文件/);

    const badCrcArchive = buildRawZip([{ name: "SKILL.md", bytes: validMd, corruptCrc: true }]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(badCrcArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/校验失败/);

    // Zip bomb: 1.5 MB of zeros compresses to ~1.5 KB (ratio > 100x).
    const bombArchive = encodeSkillZip([
      { path: "SKILL.md", bytes: validMd },
      { path: "zeros.txt", bytes: new Uint8Array(1_500_000) },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(bombArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/超出安全限制/);

    // Case-insensitive collision (SKILL.md vs skill.md on macOS/Windows) must be rejected.
    const caseCollisionArchive = buildRawZip([
      { name: "SKILL.md", bytes: validMd },
      { name: "skill.md", bytes: new TextEncoder().encode("OVERWRITTEN") },
    ]);
    await expect(
      installSkillArchive(
        { archiveBase64: Buffer.from(caseCollisionArchive).toString("base64") },
        { installRoot, mirrorClaudeRoot: null },
      ),
    ).rejects.toThrow(/重复或大小写冲突/);

    expect(isExcludedSkillSegment(".git")).toBe(true);
    expect(isExcludedSkillSegment(".env.production")).toBe(true);
    expect(isExcludedSkillSegment("id_ed25519")).toBe(true);
    expect(isExcludedSkillSegment("SKILL.md")).toBe(false);
  });

  it("detects conflicts across Claude mirror root and restricts discovered skill paths", async () => {
    const sourceDir = NodePath.join(tmpDir, "source", "mirror-skill");
    const installRoot = NodePath.join(tmpDir, "agents-skills");
    const claudeRoot = NodePath.join(tmpDir, "claude-home", "skills");
    await NodeFSP.mkdir(sourceDir, { recursive: true });
    await NodeFSP.mkdir(NodePath.join(claudeRoot, "mirror-skill"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(claudeRoot, "mirror-skill", "SKILL.md"),
      "---\nname: mirror-skill\n---\nOld Claude Skill\n",
    );
    await NodeFSP.writeFile(
      NodePath.join(sourceDir, "SKILL.md"),
      "---\nname: mirror-skill\n---\nNew Shared Skill\n",
    );
    const pkg = await packageSkillDirectory({ path: sourceDir });

    const conflict = await installSkillArchive(
      { archiveBase64: pkg.archiveBase64, skillName: "mirror-skill", conflictResolution: "ask" },
      { installRoot, mirrorClaudeRoot: claudeRoot },
    );
    expect(conflict.status).toBe("conflict");
    expect(conflict.suggestedSlug).toBe("mirror-skill-2");

    const renamed = await installSkillArchive(
      { archiveBase64: pkg.archiveBase64, skillName: "mirror-skill", conflictResolution: "rename" },
      { installRoot, mirrorClaudeRoot: claudeRoot },
    );
    expect(renamed.status).toBe("installed");
    expect(renamed.slug).toBe("mirror-skill-2");
    expect(
      await NodeFSP.readFile(NodePath.join(claudeRoot, "mirror-skill-2", "SKILL.md"), "utf8"),
    ).toContain("New Shared Skill");
    expect(
      await NodeFSP.readFile(NodePath.join(claudeRoot, "mirror-skill", "SKILL.md"), "utf8"),
    ).toContain("Old Claude Skill");
    expect(renamed.mirrorFailures).toBeUndefined();

    // When the Claude mirror directory is unwritable, primary install succeeds and mirrorFailures
    // surfaces the failed mirror directory instead of silently claiming full success.
    await NodeFSP.chmod(claudeRoot, 0o555);
    try {
      const partial = await installSkillArchive(
        {
          archiveBase64: pkg.archiveBase64,
          skillName: "mirror-skill",
          conflictResolution: "overwrite",
        },
        { installRoot, mirrorClaudeRoot: claudeRoot },
      );
      expect(partial.status).toBe("installed");
      expect(
        await NodeFSP.readFile(NodePath.join(installRoot, "mirror-skill", "SKILL.md"), "utf8"),
      ).toContain("New Shared Skill");
      expect(partial.mirrorFailures).toEqual([
        expect.objectContaining({
          targetDir: NodePath.join(claudeRoot, "mirror-skill"),
        }),
      ]);
      expect(
        await NodeFSP.readFile(NodePath.join(claudeRoot, "mirror-skill", "SKILL.md"), "utf8"),
      ).toContain("Old Claude Skill");
    } finally {
      await NodeFSP.chmod(claudeRoot, 0o755);
    }

    const providers = [
      {
        skills: [
          { name: "mirror-skill", path: NodePath.join(sourceDir, "SKILL.md"), enabled: true },
        ],
        workspaceSnapshots: [],
      },
    ];
    expect(isPathWithinDiscoveredSkills(sourceDir, providers)).toBe(true);
    expect(isPathWithinDiscoveredSkills(NodePath.join(sourceDir, "SKILL.md"), providers)).toBe(
      true,
    );
    expect(isPathWithinDiscoveredSkills(NodePath.join(tmpDir, "other-dir"), providers)).toBe(false);
  });

  it("enriches provider skills with disk updatedAt while skipping virtual/missing paths", async () => {
    const dir = NodePath.join(tmpDir, "disk-skill");
    await NodeFSP.mkdir(dir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(dir, "SKILL.md"), "# Disk Skill\n");

    const skills: ServerProviderSkill[] = [
      { name: "disk", path: NodePath.join(dir, "SKILL.md"), enabled: true },
      { name: "builtin", path: "/builtin/opencode.md", enabled: true },
      { name: "missing", path: NodePath.join(tmpDir, "missing", "SKILL.md"), enabled: true },
    ];
    const enriched = await enrichProviderSkillsUpdatedAt(skills);
    expect(enriched[0]!.updatedAt).toBeTruthy();
    expect(enriched[1]!.updatedAt).toBeUndefined();
    expect(enriched[2]!.updatedAt).toBeUndefined();
  });
});
