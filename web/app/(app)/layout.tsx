// Root layout of the app screens: pay page, dashboard and integration guide.
// The landing page has its own root layout and stylesheet, so moving between
// the two loads a fresh page and neither stylesheet leaks into the other.
import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LanguageProvider } from "../../hooks/language.tsx";
import { SITE_URL } from "../../lib/home.ts";
import { SITE_STRINGS } from "../../lib/site-strings.ts";
import "../../styles/app.css";

/** The landing page's picture. A preview that shows no picture reads its text instead. */
const image = { url: "/og.png", width: 1200, height: 630, alt: `${SITE_STRINGS.en["hero.l1"]} ${SITE_STRINGS.en["hero.l2"]}` };

// A shared link shows the page's own title and description beside the picture: Next takes them from the page where
// none are given here.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { template: "%s — Waybill", default: "Waybill" },
  openGraph: { type: "website", siteName: "Waybill", images: [image] },
  twitter: { card: "summary_large_image", images: [image] },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "48x48" },
      { url: "/icon.svg", type: "image/svg+xml" },
    ],
    apple: "/apple-touch-icon.png",
  },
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
