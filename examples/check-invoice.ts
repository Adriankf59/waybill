// Read an invoice straight from its vault. No key and no account needed.
//
//   npx tsx examples/check-invoice.ts <vault id> <invoice number>
import { Chain, held, Vault } from "../packages/sdk/src/index.ts";

const [vaultId = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF", number = "1"] =
  process.argv.slice(2);

const vault = new Vault(new Chain(), vaultId); // Chain() is Stellar testnet
const invoice = await vault.invoice(BigInt(number));

if (invoice === null) {
  console.log(`Vault has no invoice ${number}`);
} else {
  console.log("status  ", invoice.status); // Open, Partial, Paid, Cancelled or Refunded
  console.log("due     ", invoice.amount); // smallest unit: 10000000 is 1 XLM
  console.log("received", invoice.received);
  console.log("held    ", held(invoice)); // still inside the vault for this invoice
}
