import { initializeGTSPA } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const module: { default: unknown } = await import(`./translations/${locale}.json`);
  return module.default;
}

let localeRequestHandler: (locale: string) => void = () => {};
let initialized = false;

/**
 * Sets up GT's singletons once. `onLocaleRequest` receives GT's own locale changes; a later call
 * only swaps the handler, because the sign-in screen initializes GT before the app does.
 */
export function initializeI18n(onLocaleRequest: (locale: string) => void): void {
  localeRequestHandler = onLocaleRequest;
  if (initialized) return;
  initialized = true;
  void initializeGTSPA({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    locale: DEFAULT_LOCALE,
    loadTranslations,
    // GT's default drops a catalog from its cache after 60 s; call-time `m()` reads that cache.
    cacheExpiryTime: null,
    _reload: (state) => localeRequestHandler(state.locale),
  });
}
