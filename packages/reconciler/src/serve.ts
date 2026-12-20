/**
 * The reconciler service on its own, for hosting next to a built site:
 *
 *   npm run service
 *
 * Settings, all optional (see `deploy/README.md` for a server set-up):
 *
 *   PORT                         port to listen on (8787)
 *   WAYBILL_HOST                 address to listen on (127.0.0.1); keep it
 *                                behind a reverse proxy with TLS
 *   WAYBILL_TRUST_PROXY=1        count clients by the proxy's X-Real-IP header
 *   WAYBILL_STATE_DIR            folder for the key and the vault list
 *   WAYBILL_RECORDINGS_DIR       folder of recordings to serve as they are
 *                                (the repository's history/)
 *   WAYBILL_RECONCILER_SECRET    the reconciler's key, instead of the state file
 *   WAYBILL_FEE_RECIPIENT, WAYBILL_FEE_BPS, WAYBILL_MAX_VAULTS
 *   WAYBILL_RPC_URL, WAYBILL_NETWORK_PASSPHRASE
 */
import { fileURLToPath } from "node:url";

import { Chain } from "../../sdk/src/index.ts";
import { startService } from "./service.ts";

const service = await startService({
  port: Number(process.env.PORT ?? 8787),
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
