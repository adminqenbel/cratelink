import type { Metadata } from "next";
import { Geist, IBM_Plex_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { Footer } from "@/components/Footer";
import { ConsentBanner } from "@/components/ConsentBanner";

const bodyFont = Geist({
  variable: "--font-geist",
  subsets: ["latin"],
});

const dataFont = IBM_Plex_Mono({
  variable: "--font-mono",
  weight: ["400", "500"],
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Crate Link",
  description: "Share files between devices with an expiring link, QR, or short code.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${bodyFont.variable} ${dataFont.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <header className="site-header">
          <Link href="/" className="site-brand">
            <span className="site-mark" aria-hidden="true">↗</span>
            Crate Link
          </Link>
        </header>
        <div className="flex-1 flex flex-col">{children}</div>
        <Footer />
        <ConsentBanner />
      </body>
    </html>
  );
}
