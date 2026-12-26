import { execFileSync } from "node:child_process";
import type { NextConfig } from "next";

/**
 * The commit this build is made from, for the foot of the judge page: what
 * WAYBILL_COMMIT says, or else what git says here, with a plus when the tree
 * holds changes that no commit has. Empty when neither can tell, as in a copy
 * of the source without its history. It asks no network.
 */
function commit(): string {
  const named = process.env.WAYBILL_COMMIT;
  if (named !== undefined && named !== "") return named;
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const head = git("rev-parse", "--short", "HEAD");
    return git("--no-optional-locks", "status", "--porcelain", "--untracked-files=no") === "" ? head : `${head}+`;
  } catch {
    return "";
  }
}

/**
 * The web app is exported as static files: no Next.js server runs in
 * production, so the framework's server-side features (Server Actions,
 * middleware, the image optimizer, server rendering on request) are not
 * there to attack. Everything the pages read comes from Stellar testnet and
 * the reconciler service, from the browser.
 */
const config: NextConfig = {
  output: "export",
  // /pay/ is served as pay/index.html, which any static host finds.
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
  // Written into the pages as they are built: `process.env.WAYBILL_COMMIT` in the code becomes this text.
  env: { WAYBILL_COMMIT: commit() },
  // The dev badge sits on top of the landing page's corner readouts.
  devIndicators: false,
  // The repo is on TypeScript 7, which Next's build-time check cannot load;
  // `npm run typecheck` checks the web app with tsc instead.
  typescript: { ignoreBuildErrors: true },
};

export default config;
