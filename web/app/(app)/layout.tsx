// Root layout of the app screens: pay page, dashboard and integration guide.
// The landing page has its own root layout and stylesheet, so moving between
// the two loads a fresh page and neither stylesheet leaks into the other.
import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LanguageProvider } from "../../hooks/language.tsx";
import "../../styles/app.css";

export const metadata: Metadata = {
  title: { template: "%s — Waybill", default: "Waybill" },
};

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    // Browser extensions add attributes to <html> and <body> before React
    // loads; ignore those differences here (only here, not in the page).
    <html lang="en" suppressHydrationWarning>
      <body suppressHydrationWarning>
        <LanguageProvider>{children}</LanguageProvider>
      </body>
    </html>
  );
}
