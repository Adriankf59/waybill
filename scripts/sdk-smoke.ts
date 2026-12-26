/**
 * Whether the packed SDK works where a shop would use it: installed from its
 * tarball in an empty folder, with no repository around it.
 *
 *   npm run sdk:pack     makes packages/sdk/waybill-sdk-<version>.tgz, and publishes nothing
 *   npm run sdk:smoke    this
 *
 * In here everything imports `packages/sdk/src` as it stands, through `tsx`,
 * so no other test would notice a file the package lacks, a dependency it
 * does not name, or a type that leads nowhere. Installing it fetches the
 * Stellar SDK from the npm registry. Nothing after that needs a network:
 * `packages/sdk/test/installed.mjs` runs on plain Node, and the samples in
 * the package's README are type-checked against the types it brought.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The longest any step may take, the download included. */
const LIMIT_MS = 600_000;
const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { name, version } = JSON.parse(readFileSync(at("packages/sdk/package.json"), "utf8")) as { name: string; version: string };
const tarball = at(`packages/sdk/${name}-${version}.tgz`);
if (!existsSync(tarball)) fail(`There is no ${basename(tarball)} yet. Make it with: npm run sdk:pack`);
// npm tells what it starts where its own program is. Its command on Windows is a batch file, which Node does not start by itself.
const npm = process.env.npm_execpath;
if (npm === undefined) fail("Start this through npm: npm run sdk:smoke");

const samples = [...readFileSync(at("packages/sdk/README.md"), "utf8").matchAll(/^```ts\r?\n([^]*?)^```/gm)].map(([, code]) => code as string);
if (samples.length !== 3) fail(`The package's README has ${samples.length} samples, not one for each of its three calls`);

const folder = mkdtempSync(join(tmpdir(), "waybill-sdk-"));
const write = (file: string, content: string | object) => writeFileSync(join(folder, file), typeof content === "string" ? content : JSON.stringify(content, null, 2));
/** Runs a Node program in that folder, on this terminal. */
function run(program: string, ...args: string[]) {
  const { status, error } = spawnSync(process.execPath, [program, ...args], { cwd: folder, stdio: "inherit", timeout: LIMIT_MS });
  if (status !== 0) throw new Error(`${[basename(program), ...args].join(" ")}: ${error?.message ?? `ended with ${status}`}`);
}

try {
  console.log(`Installing ${basename(tarball)} in ${folder}`);
  write("package.json", { name: "a-shop", private: true, type: "module" });
  run(npm, "install", tarball, "--no-audit", "--no-fund");

  copyFileSync(at("packages/sdk/test/installed.mjs"), join(folder, "installed.mjs"));
  run("installed.mjs");

  for (const [index, sample] of samples.entries()) write(`sample-${index + 1}.ts`, sample);
  write("tsconfig.json", {
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      strict: true,
      noUncheckedIndexedAccess: true,
      noEmit: true,
      // Node's own types, which a shop would have installed, are this repository's.
      typeRoots: [at("node_modules/@types")],
      types: ["node"],
    },
    include: ["sample-*.ts"],
  });
  run(at("node_modules/typescript/bin/tsc"), "-p", ".");
  console.log("The README's three samples type-check against the installed package.");
  console.log(`\n${basename(tarball)} works outside this repository.`);
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
