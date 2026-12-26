"use client";
// The page language, EN or ID, shared by every component on a page and kept
// in this browser between visits.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { Language } from "../lib/strings.ts";
import { addressIn, appText, languageFrom, type Vars } from "../lib/ui.ts";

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
 * once the page runs in the browser. A link can ask for a language instead,
 * with `?lang=id` or `?lang=en`. That counts as the reader's choice from then
 * on, so the pages after it, whose links do not ask, stay in it.
 */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setState] = useState<Language>("en");

  const setLang = useCallback((next: Language) => {
    setState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode: the choice just doesn't persist */
    }
    // The router is handed its own state back, which keeps this from it: no page reads `lang`, and the pay page would
    // look its invoice up again for any change of the address it hears of.
    const address = addressIn(window.location.href, next);
    if (address !== null) window.history.replaceState(window.history.state, "", address);
  }, []);

  useEffect(() => {
    const linked = languageFrom(window.location.search);
    const saved = savedLanguage();
    if (linked !== null) setLang(linked);
    else if (saved !== null) setState(saved);
  }, [setLang]);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const value = useMemo(() => ({ lang, setLang }), [lang, setLang]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export const useLanguage = () => useContext(LanguageContext);

/** The app screens' copy in the current language. */
export function useT() {
  const { lang } = useLanguage();
  return useCallback((key: string, vars?: Vars) => appText(lang, key, vars), [lang]);
}
