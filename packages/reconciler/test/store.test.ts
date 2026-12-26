import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

/** For this test alone, a disk that answers in the place of Node's own `name`. */
function onDisk(t: TestContext, name: "writeSync" | "copyFileSync", answer: (...args: never[]) => unknown) {
  const mock = t.mock.method(fs, name, answer);
  // The code under test took the function by its name when it was loaded.
  syncBuiltinESMExports();
  const back = () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(back);
  return back;
}
const { writeSync, copyFileSync } = fs;
const noSpace = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

// Found on 2026-12-24: one write was made and nobody looked at how much of it
// the disk had taken. Half a file replaced the good one, and with the next save
// the good backup too.
test("a disk that takes half of what it is given at a time ends up with all of it, and so does the backup", (t) => {
  const file = join(folder(t), "state.json");
  const long = (n: number) => JSON.stringify(Array.from({ length: 5000 }, () => n));
  let writes = 0;
  onDisk(t, "writeSync", (handle: number, bytes: Uint8Array) => {
    writes++;
    return writeSync(handle, bytes.subarray(0, Math.ceil(bytes.length / 2)));
  });
  for (const n of [1, 2, 3]) {
    writeFileAtomic(file, long(n));
    assert.equal(readFileSync(file, "utf8"), long(n));
    if (n > 1) assert.equal(readFileSync(backupOf(file), "utf8"), long(n - 1));
  }
  assert.ok(writes > 6, "the disk really took a part at a time");
});

test("a disk that fills up leaves the file and its backup as they were, and nothing beside them", (t) => {
  const dir = folder(t);
  const file = join(dir, "state.json");
  writeFileAtomic(file, "[1]");
  writeFileAtomic(file, "[1,2]");
  const unharmed = () => {
    assert.equal(readFileSync(file, "utf8"), "[1,2]");
    assert.equal(readFileSync(backupOf(file), "utf8"), "[1]");
    assert.deepEqual(readdirSync(dir).sort(), ["state.json", "state.json.bak"]);
  };
  // It takes three bytes, and then says that it took none, or that there is no room.
  for (const then of [() => 0, () => assert.fail(noSpace())]) {
    let room = 3;
    const back = onDisk(t, "writeSync", (handle: number, bytes: Uint8Array) => {
      if (room === 0) return then();
      const taken = writeSync(handle, bytes.subarray(0, room));
      room -= taken;
      return taken;
    });
    assert.throws(() => writeFileAtomic(file, "[1,2,3]"), /took 3 of 7 bytes|ENOSPC/);
    back();
    unharmed();
  }
  // The new file fits, and the copy of the old one does not.
  const back = onDisk(t, "copyFileSync", (from: string, to: string) => {
    writeFileSync(to, readFileSync(from).subarray(0, 2));
    throw noSpace();
  });
  assert.throws(() => writeFileAtomic(file, "[1,2,3]"), /ENOSPC/);
  back();
  unharmed();

  // With room again, a save goes through.
  assert.equal(fs.copyFileSync, copyFileSync);
  writeFileAtomic(file, "[1,2,3]");
  assert.deepEqual([readFileSync(file, "utf8"), readFileSync(backupOf(file), "utf8")], ["[1,2,3]", "[1,2]"]);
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
