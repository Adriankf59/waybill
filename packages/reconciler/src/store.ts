/**
 * Small files that hold state a process must not lose: written so that a
 * crash leaves either the old file or the new one, never half of one, and
 * read so that a damaged file is an error and not an empty start.
 *
 * One process writes each file. Two processes sharing a state folder would
 * overwrite each other; nothing here guards against that.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";

/** Where the copy of a file from before its last save is kept. */
export const backupOf = (file: string) => `${file}.bak`;

/**
 * Writes all of `bytes`, or throws. A disk that is nearly full can take a part
 * of what it is given, and says so in nothing but the count it returns.
 */
function writeWhole(handle: number, bytes: Buffer): void {
  for (let done = 0; done < bytes.length; ) {
    const taken = writeSync(handle, bytes.subarray(done));
    if (taken <= 0) throw new Error(`The disk took ${done} of ${bytes.length} bytes and no more`);
    done += taken;
  }
}

/**
 * Replaces `file` with `text` in one step.
 *
 * The text goes to a temporary file in the same folder and is flushed to
 * disk; the file as it stood is copied to `<file>.bak`; then the temporary
 * file is renamed over `file`, which the file system does as a whole or not
 * at all. The copy takes the same way, so a disk that fills up halfway leaves
 * the last good backup too. Throws when any of that fails, and `file` is then
 * as it was.
 */
export function writeFileAtomic(file: string, text: string, mode = 0o600): void {
  const temporary = `${file}.tmp`;
  const copy = `${backupOf(file)}.tmp`;
  const handle = openSync(temporary, "w", mode);
  try {
    try {
      writeWhole(handle, Buffer.from(text));
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    if (existsSync(file)) {
      copyFileSync(file, copy);
      renameSync(copy, backupOf(file));
    }
    renameSync(temporary, file);
  } catch (error) {
    for (const left of [temporary, copy]) rmSync(left, { force: true });
    throw error;
  }
}

/**
 * Reads `file` and parses it with `parse`, which throws on anything it does
 * not accept. Returns null only when the file is not there at all. A file
 * that is there and does not parse is an error that names the backup: the
 * caller must not go on as if nothing had been stored.
 */
export function readStored<T>(file: string, parse: (text: string) => T): T | null {
  if (!existsSync(file)) {
    if (existsSync(backupOf(file))) {
      throw new Error(`${file} is missing, but ${backupOf(file)} is there. Put the backup in its place, or move it away to start empty.`);
    }
    return null;
  }
  try {
    return parse(readFileSync(file, "utf8"));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const backup = existsSync(backupOf(file)) ? ` The file from before its last save is at ${backupOf(file)}.` : "";
    throw new Error(`${file} cannot be used: ${why}.${backup} Repair it or put the backup in its place; it is not replaced with an empty one.`);
  }
}
