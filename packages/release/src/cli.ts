/**
 * waybill verify   [--strict] [--manifest <file>] [--rpc <url>] [--json]
 * waybill verify   --fixture <file> [--strict] [--json]
 * waybill evidence [--strict] [--site <url>] [--offline] [--json]
 * waybill manifest --wasm <file> --out <folder>
 *
 * `npm run verify:deployment`, `npm run verify:evidence` and `npm run
 * release:manifest` end here. None signs, sends or deploys anything.
 */
import { evidenceCommand, manifestCommand, USAGE, verifyCommand } from "./commands.ts";

const [command, ...rest] = process.argv.slice(2);
const print = (line: string) => console.log(line);

if (command === "verify") process.exit(await verifyCommand(rest, print, { env: process.env }));
if (command === "evidence") process.exit(await evidenceCommand(rest, print));
if (command === "manifest") process.exit(manifestCommand(rest, print));

console.error(USAGE);
process.exit(2);
