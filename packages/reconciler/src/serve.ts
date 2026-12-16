/**
 * The reconciler service on its own, for hosting next to a built site:
 *
 *   npm run service
 *
 * PORT sets the port (default 8787). See `service.ts` for the other settings.
 */
import { fileURLToPath } from "node:url";

import { Chain } from "../../sdk/src/index.ts";
import { startService } from "./service.ts";

const service = await startService({
  port: Number(process.env.PORT ?? 8787),
  stateDir: process.env.WAYBILL_STATE_DIR ?? fileURLToPath(new URL("../../../.waybill", import.meta.url)),
  chain: new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE),
});
console.log(`Reconciler ${service.info().reconciler} is serving ${service.info().vaults} vault(s).`);
