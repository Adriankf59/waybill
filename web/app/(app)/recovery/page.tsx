import type { Metadata } from "next";

import { RecoveryPage } from "../../../components/recovery.tsx";

export const metadata: Metadata = {
  title: "Recovery lab",
  description:
    "A shop that was down when a payment landed, replayed step by step from a recording of Waybill's delivery engine and the demo shop's server. A simulation: no wallet, no ledger.",
};

// Nothing here comes from the address or from a network: the recording is part of the page.
export default function Page() {
  return <RecoveryPage />;
}
