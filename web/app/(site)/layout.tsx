// Root layout of the landing page, with its own stylesheet. The app screens
// have theirs; see `app/(app)/layout.tsx`.
import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LanguageProvider } from "../../hooks/language.tsx";
import "../../styles/site.css";

export const metadata: Metadata = {
  title: "Waybill — stablecoin checkout on Stellar",
  description:
    "Waybill gives every order its own deposit address on a Stellar contract you own, pays you out the moment it is paid, and tells your server with a signed webhook.",
};

export default function SiteLayout({ children }: { children: ReactNode }) {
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
