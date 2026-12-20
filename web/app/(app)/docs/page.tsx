import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Metadata } from "next";

import { Docs, type ExampleFiles } from "../../../components/docs.tsx";
import { EXAMPLE_FILES } from "../../../lib/docs-content.ts";

export const metadata: Metadata = {
  title: "Integrate",
  description: "How to take payments through a Waybill vault: pay links, deposit addresses, and the TypeScript SDK.",
};

/** `examples/` at the repo root, whether Next runs from the root or from `web/`. */
const EXAMPLES = [join(process.cwd(), "examples"), join(process.cwd(), "..", "examples")].find((dir) => existsSync(dir));

/** Read at build time: the guide shows the same files that are run against testnet. */
async function example(name: string): Promise<string> {
  if (EXAMPLES === undefined) throw new Error("examples/ not found next to the web app");
  return (await readFile(join(EXAMPLES, name), "utf8")).trimEnd();
}

export default async function Page() {
  // Every sample that is a file, by the list the guide and its tests share.
  const read = await Promise.all(Object.entries(EXAMPLE_FILES).map(async ([key, name]) => [key, await example(name)] as const));
  return <Docs files={Object.fromEntries(read) as ExampleFiles} />;
}
