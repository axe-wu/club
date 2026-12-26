import { compareSemverVersions } from "@t3tools/shared/semver";

export const CLUB_MANUAL_DOWNLOAD_URL = "https://github.com/axe-wu/club";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const SIGNING_INCOMPATIBILITY_PATTERN =
  /code signature|codesign|designated requirement|did not pass validation|signature (?:mismatch|invalid|verification)|invalid signature|cannot verify.*signature|signing identity|untrusted/i;

const MISSING_OR_CORRUPT_PACKAGE_PATTERN =
  /sha512 checksum mismatch|corrupt|ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|cannot find.*(?:update|zip|dmg|exe|bridge)|bridge.*(?:not found|missing|404)|\b404\b/i;

const UNRECOVERABLE_INSTALL_PATTERN =
  /read-only (?:file system|volume)|app translocation|\b(?:EACCES|EPERM)\b|cannot (?:move|replace|update)/i;

export function isBelowMinimumAutoUpdateVersion(
  currentVersion: string,
  minimumAutoUpdateVersion: string | null | undefined,
): boolean {
  const minimum = minimumAutoUpdateVersion?.trim();
  if (!minimum || !SEMVER_PATTERN.test(minimum) || !SEMVER_PATTERN.test(currentVersion.trim())) {
    return false;
  }
  return compareSemverVersions(currentVersion.trim(), minimum) < 0;
}

export function isUnrecoverableAutoUpdateFailure(input: {
  readonly context: "check" | "download" | "install" | "background";
  readonly message: string;
  readonly cause?: string | undefined;
  readonly targetVersion?: string | null | undefined;
  readonly notAppliedVersion?: string | undefined;
}): boolean {
  const combined = `${input.message}\n${input.cause ?? ""}`;
  if (SIGNING_INCOMPATIBILITY_PATTERN.test(combined)) {
    return true;
  }
  if (
    (input.context === "download" || input.context === "install") &&
    MISSING_OR_CORRUPT_PACKAGE_PATTERN.test(combined)
  ) {
    return true;
  }
  if (input.context === "install") {
    if (UNRECOVERABLE_INSTALL_PATTERN.test(combined)) {
      return true;
    }
    if (
      input.notAppliedVersion !== undefined &&
      input.targetVersion != null &&
      input.notAppliedVersion === input.targetVersion
    ) {
      return true;
    }
  }
  return false;
}
