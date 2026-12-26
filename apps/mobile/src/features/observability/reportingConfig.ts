import type { ExpoConfig } from "expo/config";

export function hasCrashReportingConfig(extra: ExpoConfig["extra"]): boolean {
  return [extra?.eas?.projectId, extra?.eas?.observe?.endpointUrl, extra?.relay?.url].every(
    (value: unknown) => typeof value === "string" && value.trim() !== "",
  );
}
