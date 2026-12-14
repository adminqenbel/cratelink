"use client";

import { useEffect, useState } from "react";
import { isShareCode, SHARE_CODE_MINUTES, type ShareCodeLength } from "@/lib/share-code-format";
import { CountdownTimer } from "./CountdownTimer";

export function ShareCodeControl({ publicToken, codeProof }: { publicToken: string; codeProof: string }) {
  const [open, setOpen] = useState(false);
  const [length, setLength] = useState<ShareCodeLength>(4);
  const [issued, setIssued] = useState<{ code: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!copied) return;
    const reset = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(reset);
  }, [copied]);

  async function generate() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/share-code/issue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicToken, codeProof, length }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not make a code.");
      if (typeof result.code !== "string" || !isShareCode(result.code) || typeof result.expiresAt !== "string") {
        throw new Error("Could not make a code.");
      }
      setIssued(result);
      setCopied(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not make a code.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.code);
      setCopied(true);
    } catch {
      setError("Could not copy. Select the code to copy it manually.");
    }
  }

  if (!open) {
    return (
      <button type="button" className="share-code-open" onClick={() => setOpen(true)}>
        <span>Share with a code</span><span aria-hidden="true">↗</span>
      </button>
    );
  }

  return (
    <section className="share-code-control" aria-label="Share with a code">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">Share with a code</p>
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-[var(--ink-soft)] hover:underline">Hide</button>
      </div>
      {issued ? (
        <>
          <div className="code-display" aria-live="polite">
            <span className="font-data">{issued.code}</span>
            <button type="button" className="code-secondary" onClick={copy}>{copied ? "Copied" : "Copy code"}</button>
          </div>
          <CountdownTimer expiresAt={issued.expiresAt} isPermanent={false} />
          <p className="text-xs text-[var(--ink-soft)]">Tell the recipient this code and have them choose Receive on Crate Link. Each code opens the transfer once.</p>
          <button type="button" className="code-secondary" onClick={() => setIssued(null)}>Generate another code</button>
        </>
      ) : (
        <>
          <div className="code-options" role="group" aria-label="Code duration">
            <button type="button" aria-pressed={length === 4} onClick={() => setLength(4)} disabled={busy}>
              <strong>4 characters</strong><span>Up to {SHARE_CODE_MINUTES[4]} minutes</span>
            </button>
            <button type="button" aria-pressed={length === 6} onClick={() => setLength(6)} disabled={busy}>
              <strong>6 characters</strong><span>Up to {SHARE_CODE_MINUTES[6] / 60} hours</span>
            </button>
          </div>
          <p className="text-xs text-[var(--ink-soft)]">A code expires when the transfer does. Generating one replaces the previous unused code.</p>
          <button type="button" className="code-primary" onClick={generate} disabled={busy}>
            {busy ? "Generating…" : "Generate code"}
          </button>
        </>
      )}
      {error && <p className="text-xs text-[var(--danger)]" role="alert">{error}</p>}
    </section>
  );
}
