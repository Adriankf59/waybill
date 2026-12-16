import type { Metadata } from "next";
import { Suspense } from "react";

import { PayPage } from "../../../components/pay.tsx";

export const metadata: Metadata = {
  title: "Pay an invoice",
  description: "Pay a Waybill invoice with a plain transfer to its own deposit address.",
};

// The invoice comes from the link's query string, which only the browser knows.
export default function Page() {
  return (
    <Suspense>
      <PayPage />
    </Suspense>
  );
}
