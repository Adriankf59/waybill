// The small things every page of the site shares: errors said in words, a link
// that asks for a language, what a shared link shows, and the commit a build
// was made from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { builtFrom } from "../lib/judge.ts";
import { addressIn, languageFrom, reason } from "../lib/ui.ts";

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

test("an error of the RPC client, which is a plain object, is shown in its own words", () => {
  assert.equal(reason({ code: -32602, message: "startLedger must be within the ledger range: 1 - 9" }), "startLedger must be within the ledger range: 1 - 9");
  assert.equal(reason({ code: -32603 }), "error -32603");
  assert.equal(reason(new TypeError("")), "TypeError");
  assert.equal(reason({ message: "timed out\n  at line 3" }), "timed out");
  assert.equal(reason(new Error("Friendbot refused GAAA: HTTP 503")), "Friendbot refused GAAA: HTTP 503");
  assert.equal(reason("declined"), "declined");
  // Whatever is thrown, a reader never gets the name of its type instead of a reason.
  for (const thrown of [{}, { data: { reason: 7 } }, null, undefined, new Error(""), { message: "" }, { message: { nested: true } }, [1n]]) {
    const said = reason(thrown);
    assert.ok(said !== "" && !said.includes("[object") && said.length <= 160, said);
  }
});

test("a link asks for a language with ?lang, and for nothing else", () => {
  for (const [search, asked] of [
    ["?lang=id", "id"],
    ["?lang=en", "en"],
    ["?id=occ6d7d8d9a61b9d7333b169c&lang=id", "id"],
    ["", null],
    ["?lang=", null],
    ["?lang=fr", null],
    ["?lang=ID", null],
    ["?language=id", null],
  ] as const) {
    assert.equal(languageFrom(search), asked, search);
  }
  // The page as it was built knows of no address: the link is read once the page runs, and goes through the switch's own door.
  assert.match(read("web/hooks/language.tsx"), /useEffect\(\(\) => \{\n\s*const linked = languageFrom\(window\.location\.search\);[^}]*if \(linked !== null\) setLang\(linked\);/);
});

test("switching the language changes the address that asked for one, so a reload does not undo it, and no other address", () => {
  const site = "https://waybill.example";
  assert.equal(addressIn(`${site}/judge/?lang=id#judge-limits`, "en"), `${site}/judge/?lang=en#judge-limits`);
  assert.equal(addressIn(`${site}/shop/?currency=XLM&run=outage&lang=en`, "id"), `${site}/shop/?currency=XLM&run=outage&lang=id`);
  assert.equal(addressIn(`${site}/?lang=fr`, "id"), `${site}/?lang=id`);
  // What else a link says is still the same afterwards, as a pay link's description.
  const pay = new URL(addressIn(`${site}/pay/?id=3&d=Kopi%20%26%20roti%20%2B%20teh&lang=id`, "en") ?? site);
  assert.deepEqual([...pay.searchParams], [["id", "3"], ["d", "Kopi & roti + teh"], ["lang", "en"]]);

  for (const [address, lang] of [["/judge/", "id"], ["/shop/?currency=XLM", "en"], ["/judge/?lang=id", "id"], ["/judge/?language=id", "en"], ["/#lang=id", "en"]] as const) {
    assert.equal(addressIn(site + address, lang), null, address);
  }
  // The switch and the link share one door, and it is there that the address follows.
  const door = /const setLang = useCallback\([^]*?\n {2}\}, \[\]\);/.exec(read("web/hooks/language.tsx"))?.[0] ?? "";
  assert.match(door, /const address = addressIn\(window\.location\.href, next\);\n\s*if \(address !== null\) window\.history\.replaceState\(window\.history\.state, "", address\);/);
});

test("a link to any page of the app shows the same picture and icons as one to the landing page, with the page's own words", () => {
  const [app, site] = ["web/app/(app)/layout.tsx", "web/app/(site)/layout.tsx"].map(read) as [string, string];
  const partOf = (layout: string, part: RegExp) => part.exec(layout)?.[0];
  for (const part of [/const image = \{.*\};/, /metadataBase: .*,/, / {2}icons: \{[^]*?\n {2}\},/, /twitter: \{ card: "\w+"/]) {
    assert.ok(partOf(app, part) !== undefined, String(part));
    assert.equal(partOf(app, part), partOf(site, part));
  }
  for (const [, file] of app.matchAll(/(?:url|apple): "\/([\w.-]+)"/g)) assert.ok(existsSync(`web/public/${file}`), file);
  // Neither names a title or a description, or every page would be shared under the same one.
  assert.match(app, /openGraph: \{ type: "website", siteName: "Waybill", images: \[image\] \},/);
  assert.match(app, /twitter: \{ card: "summary_large_image", images: \[image\] \},/);
});

test("a build says which commit it was made from: the one it is told, or git's own, with a plus for what is on top of it", async () => {
  const before = process.env.WAYBILL_COMMIT;
  const written = async (named: string | undefined): Promise<string | undefined> => {
    if (named === undefined) delete process.env.WAYBILL_COMMIT;
    else process.env.WAYBILL_COMMIT = named;
    const { default: config } = (await import(`../next.config.ts?commit=${named}`)) as { default: { env?: Record<string, string> } };
    return config.env?.WAYBILL_COMMIT;
  };
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["--no-optional-locks", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return ""; // no git here, or no history
    }
  };
  try {
    assert.equal(await written("e14ebfc99cf4ff466b8c7e551a7c4bc0becf5d63"), "e14ebfc99cf4ff466b8c7e551a7c4bc0becf5d63");
    const head = git("rev-parse", "--short", "HEAD");
    assert.equal(await written(undefined), head === "" || git("status", "--porcelain", "--untracked-files=no") === "" ? head : `${head}+`);
  } finally {
    if (before === undefined) delete process.env.WAYBILL_COMMIT;
    else process.env.WAYBILL_COMMIT = before;
  }

  assert.deepEqual(builtFrom("e14ebfc"), { commit: "e14ebfc", changed: false });
  assert.deepEqual(builtFrom("e14ebfc+"), { commit: "e14ebfc", changed: true });
  // Nothing is shown for what is no commit: a tag, a sentence, nothing at all.
  for (const said of [undefined, "", "+", "main", "v0.1.0", "e14ebf", "e14ebfc dirty", "E14EBFC", "f".repeat(41)]) assert.equal(builtFrom(said), null, String(said));
});
