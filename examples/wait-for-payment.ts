// Wait until an invoice is paid, by asking its vault every few seconds.
//
//   npx tsx examples/wait-for-payment.ts <vault id> <invoice number>
import { Chain, Vault } from "../packages/sdk/src/index.ts";

const POLL_MS = 5000;
const [vaultId = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF", number = "1"] =
  process.argv.slice(2);
const vault = new Vault(new Chain(), vaultId);

for (;;) {
  const invoice = await vault.invoice(BigInt(number));
  if (invoice === null) throw new Error(`Vault has no invoice ${number}`);
  console.log(new Date().toISOString(), invoice.status, `${invoice.received}/${invoice.amount}`);

  if (invoice.status === "Paid") {
    // The funds are already at the payout address. Mark the order as paid here.
    break;
  }
  if (invoice.status === "Cancelled" || invoice.status === "Refunded") break;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
