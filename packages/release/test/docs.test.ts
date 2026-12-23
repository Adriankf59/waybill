// The repository's own pages. A link in them leads to a file that is there and to a heading it has, every page of docs/
// can be reached from the README, and the README stays a page one reads in a few minutes.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";

const inFolder = (folder: string) => readdirSync(folder).filter((name) => name.endsWith(".md")).map((name) => `${folder}/${name}`);
const PAGES = ["README.md", "AGENTS.md", ...inFolder("docs"), ...inFolder("deploy")];

/** A page's text without its code blocks: a `#` or a bracket in there is neither a heading nor a link. */
const prose = (page: string) => readFileSync(page, "utf8").replaceAll("\r\n", "\n").replace(/^```[^]*?^```/gm, "");

/** A heading's anchor, as GitHub makes it. */
const anchorOf = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(" ", "-");
const anchorsOf = (page: string) => new Set([...prose(page).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => anchorOf(heading as string)));

/** The links of a page that stay in this repository, pictures included: the file as seen from the root, and the heading asked for. */
function linksOf(page: string): { link: string; file: string; anchor: string | null }[] {
  return [...prose(page).matchAll(/\]\(([^()\s]+)\)/g)]
    .map(([, link]) => link as string)
    .filter((link) => !/^[a-z]+:/i.test(link))
    .map((link) => {
      const [path = "", anchor = null] = link.split("#") as [string, string?];
      return { link, file: path === "" ? page : normalize(join(dirname(page), path)).replaceAll("\\", "/"), anchor };
    });
}

test("every link between the repository's pages leads to a file that is there, and to a heading it has", () => {
  let followed = 0;
  for (const page of PAGES) {
    for (const { link, file, anchor } of linksOf(page)) {
      assert.ok(existsSync(file), `${page}: ${link} leads to no file`);
      if (anchor !== null) assert.ok(file.endsWith(".md") && anchorsOf(file).has(anchor), `${page}: ${link} leads to no heading`);
      followed += 1;
    }
  }
  assert.ok(followed >= 60, `only ${followed} links were found`);
  assert.equal(anchorOf("What `verify` can't show: a gap"), "what-verify-cant-show-a-gap");
});

// The hackathon's rules name this section, and what has to be in it: "your setup steps, any environment variables
// (no secrets) and the one command that starts your demo in a "How to run" section of your README". It was gone once,
// on 2026-12-23, when the README was made shorter.
test("the README says how to run it under the heading the rules ask for", () => {
  const section = /^## How to run\n([^]*?)^## /m.exec(readFileSync("README.md", "utf8").replaceAll("\r\n", "\n"))?.[1] ?? "";
  assert.match(section, /environment variables/i);
  assert.match(section, /^npm install\nnpm run demo\b/m);
});

test("every command the pages name is one package.json has", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  let named = 0;
  for (const page of PAGES) {
    for (const [, name] of readFileSync(page, "utf8").matchAll(/npm\s+run\s+([a-z][\w:-]*)/g)) {
      assert.ok((name as string) in scripts, `${page}: npm run ${name}`);
      named += 1;
    }
  }
  assert.ok(named >= 60, `only ${named} commands were found`);
});

test("the README leads to every page of docs/, and leaves the detail to them", () => {
  const reached = new Set(linksOf("README.md").map(({ file }) => file));
  assert.deepEqual(inFolder("docs").filter((page) => !reached.has(page)), []);
  // A picture that no page shows is only weight.
  const shown = new Set(PAGES.flatMap(linksOf).map(({ file }) => file));
  const pictures = readdirSync("docs/images").map((name) => `docs/images/${name}`);
  assert.deepEqual(pictures.filter((picture) => !shown.has(picture)), []);
  for (const picture of pictures) assert.ok(statSync(picture).size < 200_000, `${picture} is heavy`);
  // It was 1,130 lines once, a paragraph at a time. What is long belongs in docs/, with a line here that leads to it.
  const lines = readFileSync("README.md", "utf8").split("\n").length;
  assert.ok(lines <= 230, `the README has ${lines} lines`);
});
