import { EnvironmentId, type ServerProviderSkill } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  CLUB_SKILL_NEW_WINDOW_MS,
  clubSkillPreferenceKey,
  installClubSharedSkill,
  isClubSkillNew,
  isClubSkillStarred,
  partitionClubSkills,
  resolveClubSkillInstallEnvironment,
  sortClubSkillsByRecency,
} from "./clubSkills.ts";

function skill(name: string, overrides: Partial<ServerProviderSkill> = {}): ServerProviderSkill {
  return {
    name,
    path: `/home/test/.agents/skills/${name}/SKILL.md`,
    enabled: true,
    ...overrides,
  };
}

describe("clubSkills", () => {
  const nowMs = Date.parse("2026-04-10T12:00:00.000Z");

  it("sorts skills by updatedAt descending with missing timestamps last", () => {
    const oldest = skill("alpha", { updatedAt: "2026-04-01T00:00:00.000Z" });
    const newest = skill("zeta", { updatedAt: "2026-04-09T10:00:00.000Z" });
    const middle = skill("beta", { updatedAt: "2026-04-05T10:00:00.000Z" });
    const undated = skill("aardvark");

    const sorted = sortClubSkillsByRecency([oldest, undated, middle, newest]);
    expect(sorted.map((item) => item.name)).toEqual(["zeta", "beta", "alpha", "aardvark"]);
  });

  it("evaluates 7-day NEW indicator against updatedAt and seenAt", () => {
    const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const recent = skill("fresh", {
      updatedAt: isoAt(nowMs - 2 * 24 * 60 * 60 * 1000),
    });
    const stale = skill("old", {
      updatedAt: isoAt(nowMs - CLUB_SKILL_NEW_WINDOW_MS - 1000),
    });
    const undated = skill("no-time");

    expect(isClubSkillNew(recent, undefined, nowMs)).toBe(true);
    expect(isClubSkillNew(stale, undefined, nowMs)).toBe(false);
    expect(isClubSkillNew(undated, undefined, nowMs)).toBe(false);

    // Viewed after updatedAt clears NEW.
    const seenAfter = {
      [clubSkillPreferenceKey(recent)]: {
        seenAt: isoAt(nowMs - 1 * 24 * 60 * 60 * 1000),
      },
    };
    expect(isClubSkillNew(recent, seenAfter, nowMs)).toBe(false);

    // Viewed before a newer update keeps NEW active.
    const seenBefore = {
      [clubSkillPreferenceKey(recent)]: {
        seenAt: isoAt(nowMs - 3 * 24 * 60 * 60 * 1000),
      },
    };
    expect(isClubSkillNew(recent, seenBefore, nowMs)).toBe(true);
  });

  it("partitions starred, regular, and system skills without duplication", () => {
    const s1 = skill("deploy", { updatedAt: "2026-04-08T00:00:00.000Z" });
    const s2 = skill("review", { updatedAt: "2026-04-09T00:00:00.000Z" });
    const sys1 = skill("sys-a", { scope: "system", updatedAt: "2026-04-10T00:00:00.000Z" });
    const sys2 = skill("sys-b", { scope: "system", updatedAt: "2026-04-07T00:00:00.000Z" });

    const prefs = {
      deploy: { starred: true },
      "sys-a": { starred: true },
    };

    expect(isClubSkillStarred(s1, prefs)).toBe(true);
    expect(isClubSkillStarred(s2, prefs)).toBe(false);

    const partitioned = partitionClubSkills([s1, s2, sys1, sys2], prefs);
    expect(partitioned.starred.map((item) => item.name)).toEqual(["sys-a", "deploy"]);
    expect(partitioned.regular.map((item) => item.name)).toEqual(["review"]);
    expect(partitioned.system.map((item) => item.name)).toEqual(["sys-b"]);
  });

  it("resolves writable connected install environment prioritizing primary", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    expect(
      resolveClubSkillInstallEnvironment(
        [
          { environmentId: envA, enabled: true, connected: true, writable: false },
          { environmentId: envB, enabled: true, connected: true, writable: true },
        ],
        envA,
      ),
    ).toBe(envB);
    expect(
      resolveClubSkillInstallEnvironment(
        [
          { environmentId: envA, enabled: true, connected: true, writable: true },
          { environmentId: envB, enabled: false, connected: true, writable: true },
        ],
        envB,
      ),
    ).toBe(envB);
  });

  it("runs shared Skill install state machine across precheck, conflict retry, partial mirrors, and refresh", async () => {
    const envId = EnvironmentId.make("env-1");
    const card = { skillName: "demo", archiveName: "demo.skill.zip" };
    const refreshProviders = vi.fn(async () => {});

    const missing = await installClubSharedSkill({
      card,
      environmentId: envId,
      hasAttachment: false,
      installSkill: vi.fn(),
      refreshProviders,
    });
    expect(missing.kind).toBe("error");

    const installSkill = vi
      .fn()
      .mockResolvedValueOnce({
        status: "conflict",
        slug: "demo",
        existingSlug: "demo",
        suggestedSlug: "demo-2",
        targetDir: "/skills/demo",
      })
      .mockResolvedValueOnce({
        status: "installed",
        slug: "demo-2",
        targetDir: "/skills/demo-2",
        mirrorFailures: [{ targetDir: "/mirror/demo-2", message: "EACCES" }],
      })
      .mockResolvedValueOnce({
        status: "installed",
        slug: "demo-2",
        targetDir: "/skills/demo-2",
      });

    const conflict = await installClubSharedSkill({
      card,
      environmentId: envId,
      hasAttachment: true,
      readAttachmentBytes: async () => new Uint8Array([65, 66]),
      installSkill,
      refreshProviders,
    });
    expect(conflict).toMatchObject({
      kind: "conflict",
      archiveBase64: "QUI=",
      existingSlug: "demo",
      suggestedSlug: "demo-2",
    });
    expect(refreshProviders).not.toHaveBeenCalled();

    if (conflict.kind !== "conflict") throw new Error("expected conflict");
    const partial = await installClubSharedSkill({
      card,
      environmentId: conflict.environmentId,
      archiveBase64: conflict.archiveBase64,
      conflictResolution: "rename",
      customSlug: conflict.suggestedSlug,
      installSkill,
      refreshProviders,
    });
    expect(partial.kind).toBe("partial");
    expect(refreshProviders).toHaveBeenCalledTimes(1);

    const installed = await installClubSharedSkill({
      card,
      environmentId: conflict.environmentId,
      archiveBase64: conflict.archiveBase64,
      conflictResolution: "overwrite",
      installSkill,
      refreshProviders,
    });
    expect(installed).toMatchObject({
      kind: "installed",
      slug: "demo-2",
      description: "/skills/demo-2",
    });
    expect(refreshProviders).toHaveBeenCalledTimes(2);
  });
});
