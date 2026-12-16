/**
 * Everything needed to try Waybill in a browser, in one process:
 *
 *   npm run dev
 *
 * Starts the reconciler service (with its own testnet account, made on first
 * run and kept in `.waybill/`, which is git-ignored) and the Next.js dev
 * server for the web app, which calls the service directly (it answers with
 * CORS headers). Ports can be moved with WAYBILL_SERVICE_PORT and
 * WAYBILL_WEB_PORT.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { startService } from "../packages/reconciler/src/service.ts";

const SERVICE_PORT = Number(process.env.WAYBILL_SERVICE_PORT ?? 8787);
const WEB_PORT = Number(process.env.WAYBILL_WEB_PORT ?? process.env.PORT ?? 5173);
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const service = await startService({
  port: SERVICE_PORT,
  stateDir: at("../.waybill"),
  wasmPath: at("../target/wasm32v1-none/release/invoice_vault.wasm"),
  // Everything runs on this machine, the shop's server included.
  allowLocalWebhooks: true,
  log: (line) => console.log(`[reconciler] ${line}`),
});
const info = service.info();
console.log(`[reconciler] ${info.reconciler} watching ${info.vaults} vault(s) on testnet`);

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const web = spawn(process.execPath, [nextBin, "dev", at("../web"), "--port", String(WEB_PORT)], {
  // From the repo root, whatever directory `npm run dev` was started in: the
  // docs page reads `examples/` from there.
  cwd: at(".."),
  stdio: "inherit",
  // The service listens on 127.0.0.1 only; `localhost` can resolve to ::1 first.
  env: { ...process.env, NEXT_PUBLIC_WAYBILL_API: `http://127.0.0.1:${SERVICE_PORT}` },
});
web.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => web.kill(signal));

const url = `http://localhost:${WEB_PORT}/`;
console.log(`\nWaybill is starting:\n  site       ${url}\n  dashboard  ${url}dashboard/\n`);
