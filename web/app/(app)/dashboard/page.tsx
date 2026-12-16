import type { Metadata } from "next";
import { Suspense } from "react";

import { DashboardPage } from "../../../components/dashboard.tsx";

export const metadata: Metadata = {
  title: "Invoices",
  description: "Create invoices and see which ones have been paid.",
};

// The vault comes from the link's query string, which only the browser knows.
export default function Page() {
  return (
    <Suspense>
      <DashboardPage />
    </Suspense>
  );
}
