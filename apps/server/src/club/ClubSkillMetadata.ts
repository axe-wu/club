// @effect-diagnostics nodeBuiltinImport:off -- Uses node:fs/promises and node:path for best-effort lstat filesystem checks during skill timestamp enrichment.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ServerProviderSkill } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const EXCLUDED_DIRECTORY_NAMES = new Set([
  "node_modules",
  "__pycache__",
  "venv",
  ".git",
  ".svn",
  ".hg",
  ".venv",
]);

const SENSITIVE_FILENAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "token.json",
  "tokens.json",
  "auth.json",
  "cookies.json",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]);

const MAX_MTIME_SCAN_DEPTH = 3;
const MAX_MTIME_SCAN_ENTRIES = 64;

/** Returns true if a file or directory name must be excluded from Skill packaging/installation. */
export function isExcludedSkillSegment(segment: string): boolean {
  if (!segment || segment.startsWith(".")) return true;
  const lower = segment.toLowerCase();
  if (EXCLUDED_DIRECTORY_NAMES.has(lower)) return true;
  if (SENSITIVE_FILENAMES.has(lower)) return true;
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

export function resolveSkillDirFromPath(skillPath: string): string | null {
  const trimmed = skillPath.trim();
  if (!trimmed || trimmed.startsWith("/builtin/")) return null;
  const resolved = NodePath.resolve(trimmed);
  if (NodePath.basename(resolved).toLowerCase() === "skill.md") {
    return NodePath.dirname(resolved);
  }
  return resolved;
}

async function computeLatestSkillMtimeMs(skillDir: string): Promise<number | null> {
  let latest = 0;
  let scanned = 0;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_MTIME_SCAN_DEPTH || scanned >= MAX_MTIME_SCAN_ENTRIES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= MAX_MTIME_SCAN_ENTRIES) break;
      if (isExcludedSkillSegment(entry.name) || entry.isSymbolicLink()) continue;
      scanned += 1;
      const fullPath = NodePath.join(dir, entry.name);
      try {
        const stat = await NodeFSP.lstat(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.mtimeMs > latest) latest = stat.mtimeMs;
        if (stat.isDirectory() && depth < MAX_MTIME_SCAN_DEPTH) {
          await visit(fullPath, depth + 1);
        }
      } catch {
        // Skip unreadable entries during timestamp enrichment.
      }
    }
  };

  try {
    const dirStat = await NodeFSP.stat(skillDir);
    if (!dirStat.isDirectory()) return null;
    latest = dirStat.mtimeMs;
    await visit(skillDir, 0);
    return latest > 0 ? latest : null;
  } catch {
    return null;
  }
}

function formatEpochIso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

/** Enriches discovered provider skills with filesystem updatedAt ISO timestamps (best-effort, fast). */
export async function enrichProviderSkillsUpdatedAt(
  skills: ReadonlyArray<ServerProviderSkill>,
): Promise<ReadonlyArray<ServerProviderSkill>> {
  if (skills.length === 0) return skills;
  return Promise.all(
    skills.map(async (skill) => {
      if (skill.updatedAt) return skill;
      const dir = resolveSkillDirFromPath(skill.path);
      if (!dir) return skill;
      const mtimeMs = await computeLatestSkillMtimeMs(dir);
      if (mtimeMs === null || !Number.isFinite(mtimeMs)) return skill;
      return {
        ...skill,
        updatedAt: formatEpochIso(mtimeMs),
      };
    }),
  );
}
