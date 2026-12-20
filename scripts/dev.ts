/**
 * Everything needed to try Waybill in a browser, in one process:
 *
 *   npm run dev
 *
 * Starts the reconciler service (with its own testnet account, made on first
 * run and kept in `.waybill/`, which is git-ignored), the demo shop's server
 * (its vault, checkout key and webhook are made on first run and kept in
 * `.waybill/shop/`) and the Next.js dev server for the web app, which calls
 * both directly (they answer with CORS headers). Ports can be moved with
 * WAYBILL_SERVICE_PORT, WAYBILL_SHOP_PORT and WAYBILL_WEB_PORT.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { startService } from "../packages/reconciler/src/service.ts";
import { setUpShop } from "../packages/shop/src/setup.ts";
import { startShop } from "../packages/shop/src/shop.ts";

const SERVICE_PORT = Number(process.env.WAYBILL_SERVICE_PORT ?? 8787);
const SHOP_PORT = Number(process.env.WAYBILL_SHOP_PORT ?? 8790);
const WEB_PORT = Number(process.env.WAYBILL_WEB_PORT ?? process.env.PORT ?? 5173);
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const service = await startService({
  port: SERVICE_PORT,
  stateDir: at("../.waybill"),
  wasmPath: at("../target/wasm32v1-none/release/invoice_vault.wasm"),
  recordingsDir: at("../history"),
  // Everything runs on this machine, the shop's server included.
  allowLocalWebhooks: true,
  log: (line) => console.log(`[reconciler] ${line}`),
});
const info = service.info();
console.log(`[reconciler] ${info.reconciler} watching ${info.vaults} vault(s) on testnet`);

// The demo shop. Its first set-up takes about a minute on testnet, so the web
// app does not wait for it: the shop page says so until the server answers.
void (async () => {
  const log = (line: string) => console.log(`[shop] ${line}`);
  try {
    const keys = await setUpShop({
      stateDir: at("../.waybill/shop"),
      serviceUrl: `http://127.0.0.1:${SERVICE_PORT}`,
      webhookUrl: `http://127.0.0.1:${SHOP_PORT}/shop-api/webhook`,
      log,
    });
    await startShop({ port: SHOP_PORT, stateDir: at("../.waybill/shop"), keys, site: `http://localhost:${WEB_PORT}`, log });
  } catch (error) {
    log(`The demo shop did not start: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`);
  }
})();

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const web = spawn(process.execPath, [nextBin, "dev", at("../web"), "--port", String(WEB_PORT)], {
  // From the repo root, whatever directory `npm run dev` was started in: the
  // docs page reads `examples/` from there.
  cwd: at(".."),
  stdio: "inherit",
  // The service listens on 127.0.0.1 only; `localhost` can resolve to ::1 first.
  env: {
    ...process.env,
    NEXT_PUBLIC_WAYBILL_API: `http://127.0.0.1:${SERVICE_PORT}`,
    NEXT_PUBLIC_WAYBILL_SHOP: `http://127.0.0.1:${SHOP_PORT}`,
  },
});
web.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => web.kill(signal));

const url = `http://localhost:${WEB_PORT}/`;
console.log(`\nWaybill is starting:\n  site       ${url}\n  dashboard  ${url}dashboard/\n  demo shop  ${url}shop/\n`);
