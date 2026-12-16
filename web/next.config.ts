import type { NextConfig } from "next";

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
  // The dev badge sits on top of the landing page's corner readouts.
  devIndicators: false,
  // The repo is on TypeScript 7, which Next's build-time check cannot load;
  // `npm run typecheck` checks the web app with tsc instead.
  typescript: { ignoreBuildErrors: true },
};

export default config;
