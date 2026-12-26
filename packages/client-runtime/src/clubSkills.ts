import type {
  ClubSkillConflictResolution,
  ClubSkillInstallInput,
  ClubSkillInstallResult,
  ClubSkillPreference,
  EnvironmentId,
  HubSkillShareCard,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { uint8ArrayToBase64 } from "./clubForward.ts";

export const CLUB_SKILL_NEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function clubSkillPreferenceKey(skill: Pick<ServerProviderSkill, "name">): string {
  return skill.name.trim().toLowerCase();
}

export function isClubSkillStarred(
  skill: Pick<ServerProviderSkill, "name">,
  preferences: Readonly<Record<string, ClubSkillPreference>> | undefined,
): boolean {
  return preferences?.[clubSkillPreferenceKey(skill)]?.starred === true;
}

export function isClubSkillNew(
  skill: Pick<ServerProviderSkill, "name" | "updatedAt">,
  preferences: Readonly<Record<string, ClubSkillPreference>> | undefined,
  nowMs: number,
): boolean {
  if (!skill.updatedAt) return false;
  const updatedMs = Date.parse(skill.updatedAt);
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs > CLUB_SKILL_NEW_WINDOW_MS) return false;
  const seenAt = preferences?.[clubSkillPreferenceKey(skill)]?.seenAt;
  if (!seenAt) return true;
  const seenMs = Date.parse(seenAt);
  return !Number.isFinite(seenMs) || seenMs < updatedMs;
}

function skillTimestampMs(skill: Pick<ServerProviderSkill, "updatedAt">): number {
  if (!skill.updatedAt) return -1;
  const ms = Date.parse(skill.updatedAt);
  return Number.isFinite(ms) ? ms : -1;
}

export function sortClubSkillsByRecency<
  T extends Pick<ServerProviderSkill, "name" | "displayName" | "updatedAt">,
>(skills: ReadonlyArray<T>): T[] {
  return [...skills].sort((left, right) => {
    const delta = skillTimestampMs(right) - skillTimestampMs(left);
    if (delta !== 0) return delta;
    return (left.displayName ?? left.name).localeCompare(right.displayName ?? right.name);
  });
}

export interface PartitionedClubSkills<T extends ServerProviderSkill = ServerProviderSkill> {
  readonly starred: ReadonlyArray<T>;
  readonly regular: ReadonlyArray<T>;
  readonly system: ReadonlyArray<T>;
}

/**
 * Splits skills into Starred ("特别关注"), Regular, and System groups,
 * each sorted by updatedAt descending (newest first).
 */
export function partitionClubSkills<T extends ServerProviderSkill>(
  skills: ReadonlyArray<T>,
  preferences: Readonly<Record<string, ClubSkillPreference>> | undefined,
): PartitionedClubSkills<T> {
  const starred: T[] = [];
  const regular: T[] = [];
  const system: T[] = [];
  for (const skill of skills) {
    if (isClubSkillStarred(skill, preferences)) starred.push(skill);
    else if (skill.scope === "system") system.push(skill);
    else regular.push(skill);
  }
  return {
    starred: sortClubSkillsByRecency(starred),
    regular: sortClubSkillsByRecency(regular),
    system: sortClubSkillsByRecency(system),
  };
}

export function resolveClubSkillInstallEnvironment(
  candidates: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly writable: boolean;
  }>,
  primaryEnvironmentId?: EnvironmentId | null,
): EnvironmentId | null {
  const primary =
    primaryEnvironmentId &&
    candidates.find((e) => e.environmentId === primaryEnvironmentId && e.connected && e.writable);
  if (primary) return primary.environmentId;
  return candidates.find((e) => e.enabled && e.connected && e.writable)?.environmentId ?? null;
}

export function describeClubSkillShareCard(
  card: Pick<
    HubSkillShareCard,
    "skillName" | "displayName" | "fileCount" | "sizeBytes" | "sourceName" | "sourceAgentName"
  >,
  formatSize: (bytes: number) => string,
  resolve: MFunctionType = mFallback,
) {
  const sourceLabel = [card.sourceName, card.sourceAgentName].filter(Boolean).join(" · ");
  return {
    title: card.displayName ?? card.skillName,
    metaText: `${resolve(msg("Skill"))} · ${resolve(msg("{count} files", { count: card.fileCount }))} · ${formatSize(card.sizeBytes)}`,
    footerText: sourceLabel
      ? resolve(msg("From {source}", { source: sourceLabel }))
      : card.skillName,
  };
}

export type ClubSkillInstallOutcome =
  | {
      readonly kind: "conflict";
      readonly environmentId: EnvironmentId;
      readonly archiveBase64: string;
      readonly existingSlug: string;
      readonly suggestedSlug: string;
      readonly title: string;
      readonly description: string;
      readonly skipLabel: string;
      readonly renameLabel: string;
      readonly overwriteLabel: string;
    }
  | { readonly kind: "skipped"; readonly slug: string; readonly title: string }
  | {
      readonly kind: "partial" | "installed";
      readonly slug: string;
      readonly title: string;
      readonly description: string;
    }
  | { readonly kind: "error"; readonly title: string; readonly description?: string };

/**
 * Shared Skill share installation state machine (environment validation, archive download + base64,
 * conflict handling, mirror failure detection, and provider refresh).
 * Pass `archiveBase64` + `conflictResolution` when retrying after a conflict.
 */
export async function installClubSharedSkill(input: {
  readonly card: Pick<HubSkillShareCard, "archiveName" | "skillName">;
  readonly environmentId: EnvironmentId | null;
  readonly archiveBase64?: string | undefined;
  readonly conflictResolution?: ClubSkillConflictResolution | undefined;
  readonly customSlug?: string | undefined;
  readonly hasAttachment?: boolean | undefined;
  readonly readAttachmentBytes?: (() => Promise<Uint8Array>) | undefined;
  readonly installSkill: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: ClubSkillInstallInput;
  }) => Promise<ClubSkillInstallResult>;
  readonly refreshProviders: (environmentId: EnvironmentId) => Promise<unknown>;
  readonly formatError?: ((error: unknown, fallback: string) => string) | undefined;
  readonly resolve?: MFunctionType | undefined;
}): Promise<ClubSkillInstallOutcome> {
  const resolve = input.resolve ?? mFallback;
  const formatError =
    input.formatError ?? ((e: unknown, fb: string) => (e instanceof Error ? e.message : fb));
  const installFallback = resolve(msg("Couldn't install Skill"));

  let archiveBase64 = input.archiveBase64;
  if (archiveBase64 === undefined) {
    if (!input.hasAttachment) {
      return {
        kind: "error",
        title: installFallback,
        description: resolve(msg("Skill archive attachment is unavailable")),
      };
    }
    if (!input.environmentId) {
      return {
        kind: "error",
        title: installFallback,
        description: resolve(msg("Connect a local computer first to install this Skill")),
      };
    }
    const downloadFallback = resolve(msg("Couldn't download Skill archive"));
    try {
      archiveBase64 = uint8ArrayToBase64(await input.readAttachmentBytes!());
    } catch (error) {
      return {
        kind: "error",
        title: downloadFallback,
        description: formatError(error, downloadFallback),
      };
    }
  }
  const environmentId = input.environmentId!;

  let result: ClubSkillInstallResult;
  try {
    result = await input.installSkill({
      environmentId,
      input: {
        archiveBase64,
        archiveName: input.card.archiveName,
        skillName: input.card.skillName,
        conflictResolution: input.conflictResolution ?? "ask",
        ...(input.customSlug ? { customSlug: input.customSlug } : {}),
      },
    });
  } catch (error) {
    return {
      kind: "error",
      title: installFallback,
      description: formatError(error, installFallback),
    };
  }

  if (result.status === "conflict") {
    const existingSlug = result.existingSlug ?? result.slug;
    const suggestedSlug = result.suggestedSlug ?? `${result.slug}-2`;
    return {
      kind: "conflict",
      environmentId,
      archiveBase64,
      existingSlug,
      suggestedSlug,
      title: resolve(msg("Skill already exists")),
      description: resolve(
        msg("A local Skill named “{name}” already exists. How would you like to proceed?", {
          name: existingSlug,
        }),
      ),
      skipLabel: resolve(msg("Skip")),
      renameLabel: resolve(msg("Install as {name}", { name: suggestedSlug })),
      overwriteLabel: resolve(msg("Overwrite")),
    };
  }
  if (result.status === "skipped") {
    return {
      kind: "skipped",
      slug: result.slug,
      title: resolve(msg("Skipped installing Skill “{name}”", { name: result.slug })),
    };
  }

  void input.refreshProviders(environmentId).catch(() => undefined);
  const mirrorFailures = result.mirrorFailures ?? [];
  if (mirrorFailures.length > 0) {
    return {
      kind: "partial",
      slug: result.slug,
      title: resolve(msg("Partially installed Skill “{name}”", { name: result.slug })),
      description: resolve(
        msg(
          "Saved to {targetDir}, but failed to write to mirror directory {mirrorDir}. You can retry.",
          {
            targetDir: result.targetDir,
            mirrorDir: mirrorFailures.map((i) => i.targetDir).join(", "),
          },
        ),
      ),
    };
  }
  return {
    kind: "installed",
    slug: result.slug,
    title: resolve(msg("Installed Skill “{name}”", { name: result.slug })),
    description: result.targetDir,
  };
}
