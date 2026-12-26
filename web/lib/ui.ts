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

/** The language an address asks for with `?lang=id` or `?lang=en`, or null when it asks for neither. */
export function languageFrom(search: string): Language | null {
  const asked = new URLSearchParams(search).get("lang");
  return asked === "id" || asked === "en" ? asked : null;
}

/**
 * `href` with its `?lang` naming `lang`, or null when nothing has to change:
 * it asks for no language, or for this one. Left as it was, an address that
 * asks for one would undo the reader's own switch at the next reload.
 */
export function addressIn(href: string, lang: Language): string | null {
  const url = new URL(href);
  if (!url.searchParams.has("lang") || url.searchParams.get("lang") === lang) return null;
  url.searchParams.set("lang", lang);
  return url.href;
}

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

/**
 * What a thrown value says for itself. The RPC client throws plain objects
 * with a message and a code, of which `String` would only say
 * "[object Object]". The service's `errorText` does the same for its log. It is
 * not used here because every page bundles this file, and the recovery lab's
 * takes nothing from the service.
 */
function wordsOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const { message, name, code } = error as { message?: unknown; name?: unknown; code?: unknown };
  for (const said of [message, name]) if (typeof said === "string" && said !== "") return said;
  return code === undefined ? "an error without a message" : `error ${String(code)}`;
}

/** A short reason for an error message, without the host's diagnostic dump. */
export function reason(error: unknown): string {
  const text = wordsOf(error);
  return (text.split("\n")[0] ?? text).slice(0, 160);
}
