// The SDK as a package: what its manifest and README promise, held against the
// source it is built from. That the tarball works where it is installed is
// `npm run sdk:smoke`, which has to fetch the Stellar SDK for it.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

interface Manifest {
  name: string;
  version: string;
  license: string;
  type: string;
  engines: Record<string, string>;
  files: string[];
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  exports: Record<string, string | { types: string; default: string }>;
}
const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const manifestOf = (path: string) => JSON.parse(read(path)) as Manifest;
const ROOT = manifestOf("package.json");
const SDK = manifestOf("packages/sdk/package.json");
const SOURCES = readdirSync("packages/sdk/src");

test("the package asks for what its source imports, at the versions this repository is tested with", () => {
  const imported = new Set<string>();
  for (const file of SOURCES) {
    for (const [, from] of read(`packages/sdk/src/${file}`).matchAll(/^(?:import|export|\}) .*?from "([^."][^"]*)";$/gm)) {
      // A browser gets every file but this one.
      if (from?.startsWith("node:")) assert.equal(file, "server.ts", `${file} imports ${from}`);
      else imported.add(from as string);
    }
  }
  assert.deepEqual(Object.keys(SDK.dependencies).sort(), [...imported].sort());
  for (const [name, range] of Object.entries(SDK.dependencies)) assert.equal(range, ROOT.dependencies[name], name);
  assert.deepEqual([SDK.type, SDK.license, SDK.engines], [ROOT.type, ROOT.license, ROOT.engines]);
  assert.equal(read("packages/sdk/LICENSE"), read("LICENSE"));
});

test("each way into the package is a file the build makes, with its types beside it", () => {
  const { "./package.json": own, ...entries } = SDK.exports;
  assert.equal(own, "./package.json");
  assert.deepEqual(Object.keys(entries), [".", "./server"]);
  for (const [entry, target] of Object.entries(entries)) {
    assert.ok(typeof target === "object", entry);
    const [, name] = /^\.\/dist\/(\w+)\.js$/.exec(target.default) ?? [];
    assert.ok(name !== undefined && SOURCES.includes(`${name}.ts`), `${entry}: ${target.default}`);
    assert.equal(target.types, `./dist/${name}.d.ts`);
  }
  // Built anew each time it is packed, and nothing else of this folder is in it.
  assert.deepEqual(SDK.files, ["dist", "README.md"]);
  assert.match(SDK.scripts.prepack as string, /rmSync\('dist'.*&& tsc -p tsconfig\.build\.json$/);
  const { compilerOptions, include } = JSON.parse(read("packages/sdk/tsconfig.build.json")) as { compilerOptions: Record<string, unknown>; include: string[] };
  assert.deepEqual([compilerOptions.outDir, compilerOptions.rootDir, compilerOptions.declaration, include], ["dist", "src", true, ["src"]]);
});

test("the package's README installs the file that is packed, says that no registry has it, and imports only what there is", () => {
  const readme = read("packages/sdk/README.md");
  assert.ok(readme.startsWith(`# ${SDK.name}\n`));
  assert.ok(readme.includes(`npm install ../waybill/packages/sdk/${SDK.name}-${SDK.version}.tgz `), "another file than npm pack writes");
  assert.match(readme, /not on the npm registry yet/);
  for (const [, script] of readme.matchAll(/npm run ([\w:-]+)/g)) assert.ok((script as string) in ROOT.scripts, `npm run ${script}`);
  // The version it asks for beside the package is the one the package asks for.
  assert.equal(/@stellar\/stellar-sdk@(\d+)/.exec(readme)?.[1], /^\^(\d+)\./.exec(SDK.dependencies["@stellar/stellar-sdk"] as string)?.[1]);

  const codeOf = (file: string) => read(`packages/sdk/src/${file}`).replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, "");
  const entries: Record<string, string> = { [SDK.name]: codeOf("index.ts"), [`${SDK.name}/server`]: codeOf("server.ts") };
  const names = [...readme.matchAll(/^import (?:type )?\{ (.+) \} from "(waybill-sdk[^"]*)";$/gm)];
  assert.equal(names.length, 4);
  for (const [, list, entry] of names) {
    for (const name of (list as string).split(", ")) assert.match(entries[entry as string] ?? "", new RegExp(`\\b${name.replace("type ", "")}\\b`), `${entry}: ${name}`);
  }
  assert.ok(existsSync("examples") && readme.includes("/tree/main/examples"));
});
