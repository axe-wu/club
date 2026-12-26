import { GTProvider, getTranslationsSnapshot } from "gt-react";
import type { ReactNode } from "react";

import { effectiveLanguageSetting } from "@t3tools/client-runtime/locales";
import { setClubDisplayLanguage } from "@t3tools/shared/clubDisplayLanguage";

import { readBrowserClientSettings } from "../clientPersistenceStorage";
import { initializeI18n } from "./initializeI18n";
import { DEFAULT_LANGUAGE_SETTING, DEFAULT_LOCALE, resolveUiLocale } from "./locales";
import { m, setActiveLocale } from "./messages";

type LocaleTranslations = Awaited<ReturnType<typeof getTranslationsSnapshot>>;

export interface PreAuthI18n {
  readonly locale: string;
  readonly translations: LocaleTranslations;
}

/** Settings → General → Language, read from the same store the app hydrates its settings from. */
async function readSavedLanguage(): Promise<string> {
  const saved = await (
    window.desktopBridge
      ? window.desktopBridge.getClientSettings()
      : Promise.resolve(readBrowserClientSettings())
  ).catch(() => null);
  return saved ? effectiveLanguageSetting(saved) : DEFAULT_LANGUAGE_SETTING;
}

/**
 * The sign-in screen renders before the app starts, so it reads the saved language setting
 * directly and resolves it the way the app does; the app takes over once it starts.
 */
export async function preparePreAuthI18n(): Promise<PreAuthI18n> {
  initializeI18n(() => {});
  const locale = resolveUiLocale(await readSavedLanguage());
  if (locale === DEFAULT_LOCALE) {
    setActiveLocale(DEFAULT_LOCALE);
    setClubDisplayLanguage({ chinese: false, resolve: m });
    document.documentElement.lang = DEFAULT_LOCALE;
    return { locale, translations: { [DEFAULT_LOCALE]: {} } };
  }
  const translations = await getTranslationsSnapshot(locale).catch((): LocaleTranslations => ({}));
  const catalog = translations[locale];
  if (!catalog || Object.keys(catalog).length === 0) {
    setActiveLocale(DEFAULT_LOCALE);
    setClubDisplayLanguage({ chinese: false, resolve: m });
    document.documentElement.lang = DEFAULT_LOCALE;
    return { locale: DEFAULT_LOCALE, translations: { [DEFAULT_LOCALE]: {} } };
  }
  setActiveLocale(locale);
  setClubDisplayLanguage({ chinese: locale === "zh", resolve: m });
  document.documentElement.lang = locale;
  return { locale, translations };
}

export function PreAuthI18nProvider({
  i18n,
  children,
}: {
  readonly i18n: PreAuthI18n;
  readonly children: ReactNode;
}) {
  return (
    <GTProvider locale={i18n.locale} translations={i18n.translations}>
      {children}
    </GTProvider>
  );
}
