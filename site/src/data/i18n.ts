export type Locale = 'en' | 'zh-CN';

export const LOCALE_STORAGE_KEY = 'xsl-locale';

/**
 * Resolve initial UI locale from persisted `localStorage['xsl-locale']`,
 * falling back to `navigator.language` (`zh*` -> `'zh-CN'`, otherwise `'en'`).
 */
export function detectInitialLocale(): Locale {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (saved === 'en' || saved === 'zh-CN') {
        return saved;
      }
    }
  } catch {
    // Ignore storage errors (private browsing / sandboxed contexts).
  }

  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    if (navigator.language.toLowerCase().startsWith('zh')) {
      return 'zh-CN';
    }
  }

  return 'en';
}

/**
 * Persist user locale preference and synchronize `<html lang>` + `data-locale`.
 */
export function persistLocale(locale: Locale): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Ignore storage errors.
  }

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale;
    document.documentElement.dataset.locale = locale;
  }
}

/**
 * Select the localized value for the active `Locale`.
 */
export function pickLocale<T>(locale: Locale, en: T, zh: T): T {
  return locale === 'zh-CN' ? zh : en;
}
