import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { backupOf, readStored, writeFileAtomic } from "../src/store.ts";

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const list = (text: string): number[] => {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("it is not a list");
  return raw as number[];
};

test("a save replaces the file as a whole and keeps what was there before beside it", (t) => {
  const file = join(folder(t), "state.json");
  writeFileAtomic(file, "[1]");
  assert.equal(readFileSync(file, "utf8"), "[1]");
  assert.equal(existsSync(backupOf(file)), false, "nothing was there before the first save");

  writeFileAtomic(file, "[1,2]");
  assert.equal(readFileSync(file, "utf8"), "[1,2]");
  assert.equal(readFileSync(backupOf(file), "utf8"), "[1]");
  assert.equal(existsSync(`${file}.tmp`), false, "the temporary file is gone");
});

test("a save that fails leaves the file as it was", (t) => {
  const file = join(folder(t), "state.json");
  writeFileAtomic(file, "[1]");
  // Where the new text would be written first, something is in the way.
  mkdirSync(`${file}.tmp`);
  assert.throws(() => writeFileAtomic(file, "[1,2]"));
  assert.equal(readFileSync(file, "utf8"), "[1]");

  rmSync(`${file}.tmp`, { recursive: true });
  writeFileAtomic(file, "[1,2]");
  assert.equal(readFileSync(file, "utf8"), "[1,2]");
});

test("a file that is not there reads as nothing, and one that is damaged is an error that names the backup", (t) => {
  const file = join(folder(t), "state.json");
  assert.equal(readStored(file, list), null);

  writeFileAtomic(file, "[1]");
  writeFileAtomic(file, "[1,2]");
  assert.deepEqual(readStored(file, list), [1, 2]);

  writeFileSync(file, "[1,2"); // cut short, as a crash in the middle of a plain write would leave it
  assert.throws(() => readStored(file, list), /cannot be used.*state\.json\.bak.*not replaced with an empty one/s);
  writeFileSync(file, "{}");
  assert.throws(() => readStored(file, list), /it is not a list/);

  // A file that is gone while its backup is there is not an empty start either.
  rmSync(file);
  assert.throws(() => readStored(file, list), /is missing, but .*state\.json\.bak is there/);
  // Putting the backup in its place is the way back.
  writeFileSync(file, readFileSync(backupOf(file), "utf8"));
  assert.deepEqual(readStored(file, list), [1]);
});
