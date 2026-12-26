import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const CLUB_SKILL_ARCHIVE_MAX_BYTES = 5 * 1024 * 1024;
export const CLUB_SKILL_UNCOMPRESSED_MAX_BYTES = 8 * 1024 * 1024;
export const CLUB_SKILL_SINGLE_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const CLUB_SKILL_MAX_FILES = 200;

const skillArchiveBase64MaxLength = Math.ceil(CLUB_SKILL_ARCHIVE_MAX_BYTES / 3) * 4 + 16;

const skillSlug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9-_]{0,63}$/i),
);

const skillArchiveName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^[^\\/\p{Cc}]+$/u),
);

export const ClubSkillConflictResolution = Schema.Literals(["ask", "overwrite", "skip", "rename"]);
export type ClubSkillConflictResolution = typeof ClubSkillConflictResolution.Type;

export const ClubSkillReadDetailInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type ClubSkillReadDetailInput = typeof ClubSkillReadDetailInput.Type;

export const ClubSkillReadDetailResult = Schema.Struct({
  skillName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  markdown: Schema.String,
  files: Schema.Array(TrimmedNonEmptyString),
  totalSizeBytes: NonNegativeInt,
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type ClubSkillReadDetailResult = typeof ClubSkillReadDetailResult.Type;

export const ClubSkillPackageInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  skillName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
});
export type ClubSkillPackageInput = typeof ClubSkillPackageInput.Type;

export const ClubSkillPackageResult = Schema.Struct({
  skillName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  archiveName: skillArchiveName,
  archiveBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(skillArchiveBase64MaxLength)),
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(CLUB_SKILL_ARCHIVE_MAX_BYTES)),
  fileCount: PositiveInt.check(Schema.isLessThanOrEqualTo(CLUB_SKILL_MAX_FILES)),
  files: Schema.Array(TrimmedNonEmptyString),
});
export type ClubSkillPackageResult = typeof ClubSkillPackageResult.Type;

export const ClubSkillInstallInput = Schema.Struct({
  archiveBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(skillArchiveBase64MaxLength)),
  archiveName: Schema.optionalKey(skillArchiveName),
  skillName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  conflictResolution: Schema.optionalKey(ClubSkillConflictResolution),
  customSlug: Schema.optionalKey(skillSlug),
});
export type ClubSkillInstallInput = typeof ClubSkillInstallInput.Type;

export const ClubSkillInstallResult = Schema.Struct({
  status: Schema.Literals(["installed", "conflict", "skipped"]),
  slug: TrimmedNonEmptyString,
  targetDir: TrimmedNonEmptyString,
  existingSlug: Schema.optionalKey(TrimmedNonEmptyString),
  suggestedSlug: Schema.optionalKey(TrimmedNonEmptyString),
  installedFiles: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  mirrorFailures: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        targetDir: TrimmedNonEmptyString,
        message: TrimmedNonEmptyString,
      }),
    ),
  ),
});
export type ClubSkillInstallResult = typeof ClubSkillInstallResult.Type;

export const ClubSkillDeliverToAgentInput = Schema.Struct({
  agentId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  archiveBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(skillArchiveBase64MaxLength)),
  archiveName: skillArchiveName,
  skillName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  sourceAgentName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
});
export type ClubSkillDeliverToAgentInput = typeof ClubSkillDeliverToAgentInput.Type;

export const ClubSkillDeliverToAgentResult = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type ClubSkillDeliverToAgentResult = typeof ClubSkillDeliverToAgentResult.Type;

export class ClubSkillError extends Schema.TaggedError<ClubSkillError>()("ClubSkillError", {
  code: Schema.Literals([
    "not_found",
    "invalid_request",
    "too_large",
    "unsafe_archive",
    "unavailable",
  ]),
  message: Schema.String,
}) {}
