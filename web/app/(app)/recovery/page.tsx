import type { Metadata } from "next";

import { RecoveryPage } from "../../../components/recovery.tsx";

export const metadata: Metadata = {
  title: "Recovery lab",
  description:
    "A payment whose news does not get through to the shop at first, replayed step by step from a recording of Waybill's delivery engine and the demo shop's server: around a real testnet payment taken from a recording, or over a simulated ledger. The faults are simulated; no wallet, and nothing is sent.",
};

// Nothing here comes from the address or from a network: the recording is part of the page.
export default function Page() {
  return <RecoveryPage />;
}
