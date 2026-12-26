// Root layout of the landing page, with its own stylesheet. The app screens
// have theirs; see `app/(app)/layout.tsx`.
import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LanguageProvider } from "../../hooks/language.tsx";
import { SITE_URL } from "../../lib/home.ts";
import { SITE_STRINGS } from "../../lib/site-strings.ts";
import "../../styles/site.css";

const title = SITE_STRINGS.en["meta.title"] ?? "Waybill";
const description = SITE_STRINGS.en["meta.description"] ?? "";
/** Drawn from `web/og/`. A preview that shows no picture reads its text instead. */
const image = { url: "/og.png", width: 1200, height: 630, alt: `${SITE_STRINGS.en["hero.l1"]} ${SITE_STRINGS.en["hero.l2"]}` };

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title,
  description,
  alternates: { canonical: "/" },
  openGraph: { type: "website", siteName: "Waybill", url: "/", title, description, images: [image] },
  twitter: { card: "summary_large_image", title, description, images: [image] },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "48x48" },
      { url: "/icon.svg", type: "image/svg+xml" },
    ],
    apple: "/apple-touch-icon.png",
  },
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
