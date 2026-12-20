import type { Metadata } from "next";

import { JudgePage } from "../../../components/judge.tsx";

export const metadata: Metadata = {
  title: "For judges",
  description:
    "Waybill in three steps: a live checkout on Stellar testnet, a replay of a shop that was down when a payment landed, and a published order anyone can verify without a wallet.",
};

// Nothing here comes from the address: the page is drawn at build time, and reads testnet only to check the published proof.
export default function Page() {
  return <JudgePage />;
}
