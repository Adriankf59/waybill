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
 *
 * All three answer this machine and nobody else. To open the site from a
 * phone, set WAYBILL_HOST to this machine's own address on the network, and
 * open that address there. Whoever is on that network can then use all three,
 * and they are not made for strangers: webhooks may go to local addresses
 * here, and Next.js's dev server shows the source.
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
/** The address all three listen on. Set to nothing is not set: to a server that would mean every address there is. */
const HOST = process.env.WAYBILL_HOST || "127.0.0.1";
/** How that address is called. One that stands for all of a machine's addresses is none to call. */
const CALLED = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST.includes(":") ? `[${HOST}]` : HOST;
const SITE = `http://${CALLED === "127.0.0.1" ? "localhost" : CALLED}:${WEB_PORT}`;
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const service = await startService({
  port: SERVICE_PORT,
  host: HOST,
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
      serviceUrl: `http://${CALLED}:${SERVICE_PORT}`,
      webhookUrl: `http://${CALLED}:${SHOP_PORT}/shop-api/webhook`,
      // The local build, when there is one: the service has just uploaded it.
      wasmHash: info.wasmHash,
      log,
    });
    await startShop({
      port: SHOP_PORT,
      host: HOST,
      stateDir: at("../.waybill/shop"),
      keys,
      site: SITE,
      // Next.js prints the address with its number, and a browser takes that for another site than `localhost`.
      origins: [`http://127.0.0.1:${WEB_PORT}`, `http://localhost:${WEB_PORT}`],
      local: HOST === "127.0.0.1",
      log,
    });
  } catch (error) {
    log(`The demo shop did not start: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`);
  }
})();

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
// Without a hostname it listens on every address of this machine, and so to everybody on the same Wi-Fi.
const web = spawn(process.execPath, [nextBin, "dev", at("../web"), "--port", String(WEB_PORT), "--hostname", HOST], {
  // From the repo root, whatever directory `npm run dev` was started in: the
  // docs page reads `examples/` from there.
  cwd: at(".."),
  stdio: "inherit",
  // By number: the two servers listen on 127.0.0.1 only, and `localhost` can resolve to ::1 first.
  env: {
    ...process.env,
    NEXT_PUBLIC_WAYBILL_API: `http://${CALLED}:${SERVICE_PORT}`,
    NEXT_PUBLIC_WAYBILL_SHOP: `http://${CALLED}:${SHOP_PORT}`,
  },
});
web.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => web.kill(signal));

console.log(`\nWaybill is starting:\n  site       ${SITE}/\n  dashboard  ${SITE}/dashboard/\n  demo shop  ${SITE}/shop/\n`);
if (HOST !== "127.0.0.1") console.log(`It listens on ${HOST}, for everybody who can reach that address. Press Ctrl+C when you are done.\n`);
