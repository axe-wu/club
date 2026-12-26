// Preload installs desktopBridge before web code runs, so module-load detection is reliable.
export const isElectron = typeof window !== "undefined" && window.desktopBridge !== undefined;

export const configuredWebClubHubUrl =
  (import.meta.env.VITE_CLUB_HUB_URL as string | undefined)?.trim() || "";

export const isWebClubHubProxied =
  (import.meta.env.VITE_CLUB_HUB_PROXIED as string | undefined) === "1";

export const isWebClubHubConfigured = !isElectron && configuredWebClubHubUrl.length > 0;

export const isClubAccountEnabled = isElectron || isWebClubHubConfigured;

export const isSecretsFeatureEnabled = ["1", "true"].includes(
  import.meta.env.T3CODE_FEATURE_SECRETS?.trim().toLowerCase() ?? "",
);

function clubHttpsLink(value: string | undefined): string | null {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export const clubIOSDownloadUrl = clubHttpsLink(import.meta.env.VITE_CLUB_IOS_DOWNLOAD_URL);
export const clubPrivacyPolicyUrl = clubHttpsLink(import.meta.env.VITE_CLUB_PRIVACY_POLICY_URL);
