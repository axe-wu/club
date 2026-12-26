import { SYSTEM_LANGUAGE, resolveLocale } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

/** Without a saved pick, the UI follows the machine's language. */
export const DEFAULT_LANGUAGE_SETTING = SYSTEM_LANGUAGE;

/** The OS UI languages; packaged desktop pins `navigator.languages` to en-US, so ask the OS. */
function systemUiLanguages(): ReadonlyArray<string> {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  const os = window.desktopBridge?.getPreferredSystemLanguages?.() ?? [];
  return [...os, ...navigator.languages];
}

/** The catalog for a Settings → General → Language value; "system" follows the OS languages. */
export function resolveUiLocale(language: string): string {
  return resolveLocale(language, systemUiLanguages(), SUPPORTED_LOCALES, DEFAULT_LOCALE);
}
