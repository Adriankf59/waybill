// The deposit address of an invoice. It is computed from the vault's ID and
// the invoice number, so nothing is fetched.
//
//   npx tsx examples/deposit-address.ts <vault id> <invoice number>
import { depositAddress } from "../packages/sdk/src/index.ts";

const [vaultId = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF", number = "1"] =
  process.argv.slice(2);

console.log(depositAddress(vaultId, BigInt(number)));
