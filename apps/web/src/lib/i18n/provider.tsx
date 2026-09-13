"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { DICTIONARIES, type Dict, type Locale } from "./dictionaries";

interface I18nValue {
  locale: Locale;
  t: Dict;
  setLocale: (locale: Locale) => void;
}

/** Browser document language contract used by assistive technologies. */
export const HTML_LANG_BY_LOCALE: Record<Locale, string> = {
  en: "en",
  zh: "zh-CN",
  ja: "ja",
};

const I18nContext = createContext<I18nValue>({
  locale: "en",
  t: DICTIONARIES.en,
  setLocale: () => {},
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>("en");

  useEffect(() => {
    const saved = window.localStorage.getItem("mal_locale") as Locale | null;
    if (saved && DICTIONARIES[saved]) setLocaleState(saved);
  }, []);

  useEffect(() => {
    document.documentElement.lang = HTML_LANG_BY_LOCALE[locale];
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    window.localStorage.setItem("mal_locale", next);
  }, []);

  return (
    <I18nContext.Provider value={{ locale, t: DICTIONARIES[locale], setLocale }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
