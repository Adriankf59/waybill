import type { Metadata } from "next";
import { Suspense } from "react";

import { ProofPage } from "../../../components/proof.tsx";

export const metadata: Metadata = {
  title: "Order proof",
  description:
    "One published order, checked without a wallet: the invoice and its payment on Stellar testnet, the merchant's record, and the code the vault runs, each judged on its own.",
};

// Which proof comes from the link's query string, which only the browser knows.
export default function Page() {
  return (
    <Suspense>
      <ProofPage />
    </Suspense>
  );
}
