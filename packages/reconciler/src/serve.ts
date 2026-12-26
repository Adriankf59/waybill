/**
 * The reconciler service on its own, for hosting next to a built site:
 *
 *   npm run service
 *
 * Settings, all optional (see `deploy/README.md` for a server set-up):
 *
 *   PORT                         port to listen on (8787, also when it is set
 *                                and empty)
 *   WAYBILL_HOST                 address to listen on (127.0.0.1, also when it
 *                                is set and empty); keep it behind a reverse
 *                                proxy with TLS
 *   WAYBILL_TRUST_PROXY=1        count clients by the proxy's X-Real-IP header
 *   WAYBILL_STATE_DIR            folder for the key and the vault list
 *   WAYBILL_RECORDINGS_DIR       folder of recordings to serve as they are
 *                                (the repository's history/)
 *   WAYBILL_RECONCILER_SECRET    the reconciler's key, instead of the state file
 *   WAYBILL_FEE_RECIPIENT        account the vaults pay this service's fee to
 *                                (the reconciler's own)
 *   WAYBILL_FEE_BPS              that fee, in hundredths of a percent (50)
 *   WAYBILL_MAX_VAULTS           how many vaults it watches before it takes on
 *                                no more (200); the ones it has stay
 *   WAYBILL_MAX_SETTLE_FEE       the most one settlement may cost in network
 *                                fees, in XLM (50). A payment that costs more
 *                                waits until the price falls or this is raised;
 *                                its vault's status says so, and the other
 *                                vaults go on
 *   WAYBILL_MAX_DAILY_FEES       the same for all the settlements of one vault
 *                                in a day (200)
 *   WAYBILL_MAX_SETTLE_FEE_OTHER, WAYBILL_MAX_DAILY_FEES_OTHER
 *                                both again, for invoices in a token that this
 *                                service does not know (1 and 5, and no more
 *                                than the two above unless they are set).
 *                                Raise them for a merchant you trust who bills
 *                                in one: its contract has a say in the price
 *   WAYBILL_RPC_URL, WAYBILL_NETWORK_PASSPHRASE
 *
 * A vault is taken on when it runs the published build
 * (`packages/sdk/src/published.ts`), names this reconciler, and pays that fee
 * to that account. The limits on fees are testnet's, where XLM is free and its
 * price for storage has jumped before. Where XLM is money, set them lower.
 */
import { fileURLToPath } from "node:url";

import { Chain } from "../../sdk/src/index.ts";
import { startService } from "./service.ts";

const service = await startService({
  port: Number(process.env.PORT || 8787),
  host: process.env.WAYBILL_HOST,
  stateDir: process.env.WAYBILL_STATE_DIR ?? fileURLToPath(new URL("../../../.waybill", import.meta.url)),
  chain: new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE),
  recordingsDir: process.env.WAYBILL_RECORDINGS_DIR ?? fileURLToPath(new URL("../../../history", import.meta.url)),
});
console.log(`Reconciler ${service.info().reconciler} is serving ${service.info().vaults} vault(s).`);

// systemd and Docker stop a service with SIGTERM: finish the current request and go.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    service.stop();
    process.exit(0);
  });
}
