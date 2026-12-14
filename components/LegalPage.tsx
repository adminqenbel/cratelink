import type { ReactNode } from "react";
import Link from "next/link";

export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <main className="page-frame surface px-5 sm:px-9 py-8">
      <header className="border-b border-[var(--line)] pb-5 mb-6">
        <h1 className="file-heading">{title}</h1>
        <p className="text-xs text-[var(--ink-soft)] mt-2">Last updated {updated}</p>
      </header>
      <div className="prose-legal">{children}</div>
      <Link href="/" className="mt-5 inline-block text-xs text-[var(--ink-soft)] underline">Back to Crate Link</Link>
    </main>
  );
}
