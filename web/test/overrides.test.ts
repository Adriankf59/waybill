// `overrides` in package.json puts an empty package in place of what Stellar
// Wallets Kit needs for wallets this app does not offer. Offering one of them
// with its line still there does not always stop the build: with Ledger,
// Trezor or HOT Wallet the picker comes up short, and says nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

const KIT = "node_modules/@creit.tech/stellar-wallets-kit";
const read = (path: string) => readFileSync(path, "utf8");

test("the wallets the app offers need no package that the overrides leave empty", () => {
  const { overrides } = JSON.parse(read("package.json")) as { overrides: Record<string, string> };
  const empty = Object.keys(overrides).filter((name) => overrides[name]?.startsWith("npm:empty-npm-package@"));
  assert.ok(empty.includes("@walletconnect/sign-client"));

  const { exports } = JSON.parse(read(`${KIT}/package.json`)) as { exports: Record<string, { import: string }> };
  const seen = new Set<string>();
  const asked = new Set<string>();
  const follow = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, from = ""] of read(file).matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      if (from.startsWith(".")) follow(join(dirname(file), from));
      else asked.add(from);
    }
  };
  // What the app asks the kit for, and every file of the kit behind it.
  const entries = [...read("web/lib/wallet.ts").matchAll(/["']@creit\.tech\/stellar-wallets-kit(\/[^"']+)["']/g)].map(([, path]) => exports[`.${path}`]?.import ?? "");
  assert.ok(entries.length >= 2 && !entries.includes(""));
  for (const entry of entries) follow(join(KIT, entry));

  assert.ok(asked.has("@albedo-link/intent"), "the kit's imports were not read");
  assert.deepEqual([...asked].filter((from) => empty.some((name) => from === name || from.startsWith(`${name}/`))), []);
});
