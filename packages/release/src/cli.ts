/**
 * waybill verify   [--strict] [--manifest <file>] [--rpc <url>] [--json]
 * waybill verify   --fixture <file> [--strict] [--json]
 * waybill manifest --wasm <file> --out <folder>
 *
 * `npm run verify:deployment` and `npm run release:manifest` end here. Neither
 * signs, sends or deploys anything.
 */
import { manifestCommand, USAGE, verifyCommand } from "./commands.ts";

const [command, ...rest] = process.argv.slice(2);
const print = (line: string) => console.log(line);

if (command === "verify") process.exit(await verifyCommand(rest, print, { env: process.env }));
if (command === "manifest") process.exit(manifestCommand(rest, print));

console.error(USAGE);
process.exit(2);
