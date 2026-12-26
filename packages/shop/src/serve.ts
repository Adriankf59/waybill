/**
 * The demo shop on its own, for hosting next to a built site and the
 * reconciler service:
 *
 *   npm run shop:setup    once: makes the shop's vault, checkout key and webhook
 *   npm run shop
 *
 * Settings (see `deploy/README.md` for a server set-up):
 *
 *   WAYBILL_SHOP_PORT            port to listen on (8790)
 *   WAYBILL_HOST                 address to listen on (127.0.0.1); keep it
 *                                behind a reverse proxy with TLS
 *   WAYBILL_TRUST_PROXY=1        count clients by the proxy's X-Real-IP header
 *   WAYBILL_SHOP_STATE_DIR       folder with shop.json and the orders file
 *   WAYBILL_SITE                 origin of the site (http://localhost:5173).
 *                                Pay links lead there, and in a browser only
 *                                its pages can place orders
 *   WAYBILL_RPC_URL, WAYBILL_NETWORK_PASSPHRASE
 *
 * `shop:setup` also reads:
 *
 *   WAYBILL_SERVICE_URL          where the reconciler service answers
 *                                (http://127.0.0.1:8787)
 *   WAYBILL_SHOP_WEBHOOK_URL     where the service sends the shop's webhooks
 *                                (<WAYBILL_SITE>/shop-api/webhook)
 */
import { fileURLToPath } from "node:url";

import { Chain } from "../../sdk/src/index.ts";
import { loadShopKeys, setUpShop } from "./setup.ts";
import { startShop } from "./shop.ts";

const stateDir = process.env.WAYBILL_SHOP_STATE_DIR ?? fileURLToPath(new URL("../../../.waybill/shop", import.meta.url));
const site = process.env.WAYBILL_SITE ?? "http://localhost:5173";
const chain = new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE);

if (process.argv[2] === "setup") {
  const keys = await setUpShop({
    stateDir,
    chain,
    serviceUrl: process.env.WAYBILL_SERVICE_URL ?? "http://127.0.0.1:8787",
    webhookUrl: process.env.WAYBILL_SHOP_WEBHOOK_URL ?? new URL("/shop-api/webhook", site).toString(),
  });
  console.log(`The shop is set up: vault ${keys.vault}, webhook to ${keys.webhookUrl}.`);
  console.log(`${stateDir}/shop-owner.json holds the owner's keys. The shop's server does not read it; move it somewhere safe.`);
  process.exit(0);
}

const keys = loadShopKeys(stateDir);
if (keys === null) {
  console.error(`No shop in ${stateDir} yet. Run "npm run shop:setup" first, with the reconciler service running.`);
  process.exit(1);
}
const shop = await startShop({
  port: Number(process.env.WAYBILL_SHOP_PORT || 8790),
  host: process.env.WAYBILL_HOST,
  stateDir,
  keys,
  site,
  chain,
});

// systemd and Docker stop a service with SIGTERM: finish the current request and go.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shop.stop();
    process.exit(0);
  });
}
