import type { Metadata } from "next";

import { JudgePage } from "../../../components/judge.tsx";

export const metadata: Metadata = {
  title: "For judges",
  description:
    "Check Waybill in three minutes, with no wallet: cause an outage in the live demo shop, verify a shipped order on Stellar testnet, and replay a simulated outage around a recorded testnet payment.",
};

// Nothing here comes from the address: the page is drawn at build time, and reads testnet only to check the published proof.
export default function Page() {
  return <JudgePage />;
}
