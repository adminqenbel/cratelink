"use client";

import { useRef, useState, type FormEvent } from "react";
import { isShareCode, normalizeShareCode } from "@/lib/share-code-format";

export function ReceiveCodeForm() {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function receive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!isShareCode(code)) {
      setError("Enter the 4- or 6-character code from the sender.");
      input.current?.focus();
      return;
    }

    setBusy(true);
    try {
      const response = await fetch("/api/share-code/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || "Could not open the transfer.");
      } else if (typeof data.path === "string" && /^\/f\/r_[A-Za-z0-9_-]{43}$/.test(data.path)) {
        window.location.assign(data.path);
        return;
      } else {
        setError("Could not open the transfer.");
      }
    } catch {
      setError("Could not reach Crate Link. Please try again.");
    }
    setBusy(false);
  }

  return (
    <form className="receive-form" onSubmit={receive}>
      <label htmlFor="receive-code">Share code</label>
      <input
        ref={input}
        id="receive-code"
        value={code}
        onChange={(event) => {
          setCode(normalizeShareCode(event.target.value).slice(0, 6));
          if (error) setError(null);
        }}
        type="text"
        autoCapitalize="characters"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "receive-code-error" : undefined}
        placeholder="4 or 6 characters"
        disabled={busy}
      />
      {error && <p id="receive-code-error" className="receive-error" role="alert">{error}</p>}
      <button type="submit" disabled={busy} className="receive-button">
        <span>{busy ? "Opening…" : "Open transfer"}</span>
        <span aria-hidden="true">↗</span>
      </button>
    </form>
  );
}
