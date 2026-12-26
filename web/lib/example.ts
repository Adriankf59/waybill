// What the app opens for someone who arrives with nothing of their own: the
// demo shop's vault, and the first invoice paid in it. The vault is the one
// the deployment manifest names, so a new shop vault needs no change here.
import manifest from "../../deployments/testnet.json";
import { EXAMPLE_VAULT } from "./config.ts";
import { encodeMeta, PAY_PATH, toParam } from "./data.ts";

/** The demo shop's vault, read by anyone and owned by the shop. */
export const SHOP_VAULT: string = manifest.contracts.find((contract) => contract.role === "demo-shop")?.id ?? EXAMPLE_VAULT;

/** The shop's first order, as its server wrote it into invoice 1. The pay page shows it only if it hashes to what the vault stores. */
const FIRST_ORDER = encodeMeta({ merchant: "Waybill Demo Shop", description: "Shipping icon set" });

/** A paid invoice's page, with its receipt: what a payer sees once a payment is through. */
export const EXAMPLE_INVOICE = `${PAY_PATH}?vault=${SHOP_VAULT}&id=1&d=${toParam(FIRST_ORDER)}`;
