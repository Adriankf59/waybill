// Small helpers shared by the app screens: labels, dates and error text.
// Free of React and the DOM, so they can be tested on their own.
import { STRINGS, type Language } from "./strings.ts";

export type Vars = Record<string, string | number | bigint>;

/** Text for `key` in `lang`, with `{name}` filled from `vars`. Falls back to English, then to the key. */
export function translate(
  strings: Record<Language, Record<string, string>>,
  lang: Language,
  key: string,
  vars: Vars = {},
): string {
  const text = strings[lang][key] ?? strings.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? ""));
}

/** The app screens' copy. */
export const appText = (lang: Language, key: string, vars?: Vars) => translate(STRINGS, lang, key, vars);

export const shorten = (address: string, tail = 6) => `${address.slice(0, 4)}…${address.slice(-tail)}`;
export const invoiceLabel = (id: bigint | number) => `#${String(id).padStart(4, "0")}`;

const locale = (lang: Language) => (lang === "id" ? "id-ID" : "en-GB");

/** A date in Jakarta time, optionally with the hour. */
export function when(lang: Language, timestamp: number, withTime = false): string {
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Jakarta" };
  if (withTime) Object.assign(options, { hour: "2-digit", minute: "2-digit", hour12: false });
  const text = new Intl.DateTimeFormat(locale(lang), options).format(timestamp);
  return withTime ? `${text} WIB` : text;
}

export const shortDate = (lang: Language, timestamp: number) =>
  new Intl.DateTimeFormat(locale(lang), { day: "numeric", month: "short", timeZone: "Asia/Jakarta" }).format(timestamp);

/**
 * Puts `text` on the clipboard and says how it went. When the browser
 * refuses (no permission, a page that is not secure, an old browser),
 * `fallback` gets its turn: it selects the text on the page and tries the
 * old way of copying. "manual" means neither worked, and the text is left
 * selected for the reader to copy by hand.
 */
export async function copyText(
  text: string,
  clipboard: { writeText(text: string): Promise<void> } | undefined,
  fallback: () => boolean,
): Promise<"copied" | "manual"> {
  try {
    if (clipboard === undefined) throw new Error("This page has no clipboard");
    await clipboard.writeText(text);
    return "copied";
  } catch {
    try {
      return fallback() ? "copied" : "manual";
    } catch {
      return "manual";
    }
  }
}

/** A link that opens WhatsApp with `text` ready to send to whoever the sender picks. */
export const whatsappLink = (text: string) => `https://wa.me/?text=${encodeURIComponent(text)}`;

/** A short reason for an error message, without the host's diagnostic dump. */
export function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n")[0] ?? text).slice(0, 160);
}
