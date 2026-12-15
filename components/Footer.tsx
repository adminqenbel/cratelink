import Link from "next/link";

export function Footer() {
  const year = new Date().getFullYear();

  return (
    <footer className="mt-auto border-t border-[var(--line)] pb-20 sm:pb-12">
      <div className="mx-auto grid max-w-[1168px] gap-6 px-[clamp(20px,5vw,56px)] py-7 sm:grid-cols-[1fr_auto] sm:items-start">
        <div className="max-w-sm">
          <p className="text-sm font-semibold">File Link by Qenbel</p>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-soft)]">
            File Link checks new uploads for supported formats and malware. Senders and recipients are responsible for the files they share and download.
          </p>
          <p className="mt-3 text-xs text-[var(--ink-soft)]">© {year} QenBel Technologies. All rights reserved.</p>
        </div>
        <div>
          <nav aria-label="Support" className="flex flex-wrap gap-x-4 gap-y-2 text-xs font-medium">
            <a href="https://qenbel.site/#contact" className="text-[var(--accent)] hover:underline">Qenbel support</a>
            <a href="mailto:contact@qenbel.site?subject=File%20Link%20support" className="text-[var(--accent)] hover:underline">Email Qenbel</a>
          </nav>
          <nav aria-label="Legal" className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-xs text-[var(--ink-soft)]">
            <Link href="/terms" className="hover:text-[var(--accent)] hover:underline">Terms</Link>
            <Link href="/privacy" className="hover:text-[var(--accent)] hover:underline">Privacy</Link>
          </nav>
        </div>
      </div>
    </footer>
  );
}
