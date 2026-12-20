import type { Metadata } from "next";
import { Suspense } from "react";

import { ShopPage } from "../../../components/shop.tsx";

export const metadata: Metadata = {
  title: "Demo shop",
  description: "A small shop paid through Waybill: checkout, payout, signed webhook and download, on Stellar testnet.",
};

// The order comes from the link's query string, which only the browser knows.
export default function Page() {
  return (
    <Suspense>
      <ShopPage />
    </Suspense>
  );
}
