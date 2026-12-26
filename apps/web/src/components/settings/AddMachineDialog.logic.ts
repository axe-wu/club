export const TARGET_MACHINE_SYSTEMS = ["Linux", "macOS", "Windows"] as const;
export type TargetMachineSystem = (typeof TARGET_MACHINE_SYSTEMS)[number];

export const DEFAULT_CLUB_DOWNLOAD_URL = "https://github.com/axe-wu/club";
const DEFAULT_CLUB_HUB_URL = "http://127.0.0.1:4300";

export function normalizeClubHubUrlForGuide(rawUrl: string | null | undefined): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return DEFAULT_CLUB_HUB_URL;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return DEFAULT_CLUB_HUB_URL;
  }
  return parsed.href.replace(/\/+$/, "");
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

export function buildHeadlessMachineConnectCommand(input: {
  readonly system: TargetMachineSystem;
  readonly hubUrl?: string | null;
  readonly enrollCode: string;
}): string {
  const hubUrl = normalizeClubHubUrlForGuide(input.hubUrl);
  const code = input.enrollCode.trim();
  if (input.system === "Windows") {
    const scriptUrl = escapePowerShellSingleQuoted(`${hubUrl}/api/hub/computers/install.ps1`);
    const safeCode = escapePowerShellSingleQuoted(code);
    return `$env:CLUB_ENROLL_CODE='${safeCode}'; irm '${scriptUrl}' | iex`;
  }
  const scriptUrl = escapePosixSingleQuoted(`${hubUrl}/api/hub/computers/install.sh`);
  const safeCode = escapePosixSingleQuoted(code);
  return `curl -fsSL '${scriptUrl}' | env CLUB_ENROLL_CODE='${safeCode}' sh`;
}
