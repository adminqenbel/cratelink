import type { Metadata } from "next";
import { Geist, IBM_Plex_Mono } from "next/font/google";
import Image from "next/image";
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

const description = "Share files between devices with an expiring link, QR, or short code.";

export const metadata: Metadata = {
  applicationName: "File Link",
  title: { default: "File Link", template: "%s | File Link" },
  description,
  openGraph: { title: "File Link", siteName: "File Link by Qenbel", description },
  icons: { apple: "/file-link-logo.png" },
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
            <Image src="/file-link-logo.png" alt="" width={42} height={42} unoptimized className="site-mark" />
            File Link
          </Link>
          <a href="https://qenbel.site" className="site-credit">
            <span>by</span>
            <Image src="/qenbel-wordmark.png" alt="Qenbel" width={76} height={17} unoptimized />
          </a>
        </header>
        <div className="flex-1 flex flex-col">{children}</div>
        <Footer />
        <ConsentBanner />
      </body>
    </html>
  );
}
