"use client";
// The page language, EN or ID, shared by every component on a page and kept
// in this browser between visits.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { Language } from "../lib/strings.ts";
import { appText, type Vars } from "../lib/ui.ts";

const STORAGE_KEY = "waybill-lang";

interface LanguageState {
  lang: Language;
  setLang: (lang: Language) => void;
}

const LanguageContext = createContext<LanguageState>({ lang: "en", setLang: () => {} });

function savedLanguage(): Language | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === "id" || saved === "en" ? saved : null;
  } catch {
    return null; // private mode
  }
}

/**
 * Pages are exported as static HTML in English; the saved choice is applied
 * once the page runs in the browser.
 */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setState] = useState<Language>("en");

  useEffect(() => {
    const saved = savedLanguage();
    if (saved !== null) setState(saved);
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const setLang = useCallback((next: Language) => {
    setState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode: the choice just doesn't persist */
    }
  }, []);

  const value = useMemo(() => ({ lang, setLang }), [lang, setLang]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export const useLanguage = () => useContext(LanguageContext);

/** The app screens' copy in the current language. */
export function useT() {
  const { lang } = useLanguage();
  return useCallback((key: string, vars?: Vars) => appText(lang, key, vars), [lang]);
}
