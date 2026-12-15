"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { generateQrDataUrl } from "@/lib/qr";
import {
  ALLOWED_EXPIRATIONS_MINUTES,
  ALLOWED_MAX_DOWNLOADS,
  EXPIRATION_LABELS,
  MAX_DOWNLOADS_LIMIT,
  MAX_EXPIRATION_MINUTES,
  MAX_FILES_PER_BATCH,
  MAX_FILE_SIZE_BYTES,
  MIN_DOWNLOADS_LIMIT,
  MIN_EXPIRATION_MINUTES,
  NEAR_FULL_EXPIRATION_MINUTES,
} from "@/lib/constants";
import { hasConsent } from "@/lib/consent";
import { zipFiles } from "@/lib/zip";
import { addToHistory } from "@/lib/history";
import { uploadFileWithProgress } from "@/lib/uploadWithProgress";
import { CountdownTimer } from "./CountdownTimer";
import { StatsToggle } from "./StatsToggle";
import { ShareCodeControl } from "./ShareCodeControl";

type Stage = "idle" | "choosing" | "uploading" | "ready" | "banned";
const CUSTOM = "custom" as const;
const CONCURRENCY = 3;
const SESSION_KEY = "cratelink:lastResults";
const LARGE_FILE_BYTES = 20 * 1024 * 1024; // 20 MB — "this might take a while"

interface Capacity {
  status: "ok" | "near_full" | "full";
}

type CustomUnit = "minutes" | "hours" | "days";

const UNIT_MINUTES: Record<CustomUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
};

interface FileResult {
  shareUrl: string;
  publicToken: string;
  filename: string;
  expiresAt: string | null;
  isPermanent: boolean;
  isAdmin: boolean;
  codeProof?: string;
}

interface GroupResult {
  shareUrl: string;
  publicToken: string;
  filenames: string[];
  expiresAt: string | null;
  isPermanent: boolean;
  isAdmin: boolean;
  codeProof?: string;
}

type QueueStatus = "queued" | "uploading" | "done" | "error";

interface QueueItem {
  id: string;
  file: File;
  status: QueueStatus;
  progress?: number;
  error?: string;
  result?: FileResult;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function QueueStatusIcon({ item }: { item: QueueItem }) {
  if (item.status === "done") {
    return (
      <span className="text-[var(--accent)]" aria-label="Uploaded" title="Uploaded">
        ✓
      </span>
    );
  }
  if (item.status === "error") {
    return (
      <span className="text-[var(--accent)]" aria-label="Failed" title={item.error}>
        !
      </span>
    );
  }
  if (item.status === "uploading") {
    return (
      <span
        className="inline-block w-3 h-3 rounded-full border-2 border-[var(--accent)] border-t-transparent animate-spin"
        aria-label="Uploading"
      />
    );
  }
  return null;
}

/** Keep Permanently re-verifies a fresh admin code at the moment it's used,
 * independent of how the file was originally uploaded — see
 * app/api/keep-permanent/[token]/route.ts. A code entered minutes earlier
 * during upload would likely have already rotated past its 30s window by
 * the time someone clicks this, so it always asks fresh. */
function KeepPermanentlyControl({
  publicToken,
  onPromoted,
}: {
  publicToken: string;
  onPromoted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/keep-permanent/${publicToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminCode: code.trim() }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Could not keep this file permanently.");
      }
      onPromoted();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="rounded-md bg-[var(--accent)] text-white px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent-hover)] transition-colors"
      >
        Keep permanently
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-1.5 w-full">
      <div className="flex gap-2">
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="Authenticator code"
          placeholder="Admin code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          className="flex-1 bg-white border border-[var(--line)] rounded-md px-2.5 py-1.5 text-xs font-data"
        />
        <button
          onClick={confirm}
          disabled={busy}
          className="rounded-md bg-[var(--accent)] text-white px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent-hover)] transition-colors disabled:opacity-50"
        >
          {busy ? "…" : "Confirm"}
        </button>
        <button
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
          className="text-xs text-[var(--ink-soft)] underline"
        >
          Cancel
        </button>
      </div>
      {error && <p className="text-xs text-[var(--accent)]">{error}</p>}
    </div>
  );
}

function ResultRow({ result }: { result: FileResult }) {
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [showQr, setShowQr] = useState(true);
  const [permanent, setPermanent] = useState(result.isPermanent);
  const [expiresAt, setExpiresAt] = useState(result.expiresAt);

  // Shown by default right after upload — a QR someone has to click to
  // reveal defeats "hand your phone to a friend to scan" as the common
  // case. generateQrDataUrl only ever encodes the share URL (lib/qr.ts).
  useEffect(() => {
    let cancelled = false;
    generateQrDataUrl(result.shareUrl).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [result.shareUrl]);

  async function toggleQr() {
    if (!showQr && !qrDataUrl) {
      setQrDataUrl(await generateQrDataUrl(result.shareUrl));
    }
    setShowQr((v) => !v);
  }

  async function downloadQr() {
    const url = qrDataUrl ?? (await generateQrDataUrl(result.shareUrl));
    if (!qrDataUrl) setQrDataUrl(url);
    const a = document.createElement("a");
    a.href = url;
    a.download = `file-link-qr-${result.filename}.png`;
    a.click();
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(result.shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // non-fatal
    }
  }

  return (
    <div className="border border-[var(--line)] rounded-lg p-4 bg-white/70">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-sm break-all">
            {result.filename}
            {result.isAdmin && (
              <span className="ml-2 align-middle inline-block rounded-full bg-[var(--accent)] text-white text-[10px] font-medium px-1.5 py-0.5 font-data">
                ADMIN
              </span>
            )}
          </p>
          <CountdownTimer expiresAt={expiresAt} isPermanent={permanent} />
        </div>
      </div>

      {result.codeProof && <ShareCodeControl publicToken={result.publicToken} codeProof={result.codeProof} />}

      {showQr && qrDataUrl && (
        <div className="mt-3 flex justify-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qrDataUrl}
            alt={`QR code for ${result.filename}`}
            width={140}
            height={140}
            className="rounded bg-white p-2 border border-[var(--line)]"
          />
        </div>
      )}

      <p className="font-data text-xs text-[var(--ink-soft)] break-all mt-2">{result.shareUrl}</p>

      <div className="flex flex-wrap items-center gap-2 mt-3">
        <button
          onClick={copyLink}
          className="rounded-md border border-[var(--accent)] text-[var(--accent)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent)] hover:text-white transition-colors"
        >
          {copied ? "Copied!" : "Copy link"}
        </button>
        <button
          onClick={toggleQr}
          className="rounded-md border border-[var(--accent)] text-[var(--accent)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent)] hover:text-white transition-colors"
        >
          {showQr ? "Hide QR" : "Show QR"}
        </button>
        <button
          onClick={downloadQr}
          className="rounded-md border border-[var(--accent)] text-[var(--accent)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent)] hover:text-white transition-colors"
        >
          Save QR
        </button>
        {/* Keep Permanently only ever shows for admin-uploaded files — it
            also re-verifies a fresh admin code server-side regardless, but
            there's no reason to dangle the option in front of everyone. */}
        {!permanent && result.isAdmin && (
          <KeepPermanentlyControl
            publicToken={result.publicToken}
            onPromoted={() => {
              setPermanent(true);
              setExpiresAt(null);
            }}
          />
        )}
      </div>

      <div className="mt-3">
        <StatsToggle token={result.publicToken} />
      </div>
    </div>
  );
}

function GroupResultCard({ result }: { result: GroupResult }) {
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [permanent, setPermanent] = useState(result.isPermanent);
  const [expiresAt, setExpiresAt] = useState(result.expiresAt);

  useEffect(() => {
    let cancelled = false;
    generateQrDataUrl(result.shareUrl).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [result.shareUrl]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(result.shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // non-fatal
    }
  }

  function downloadQr() {
    if (!qrDataUrl) return;
    const a = document.createElement("a");
    a.href = qrDataUrl;
    a.download = "file-link-qr-bundle.png";
    a.click();
  }

  return (
    <div className="border border-[var(--line)] rounded-lg p-4 bg-white/70">
      <p className="font-medium text-sm">
        {result.filenames.length} files
        {result.isAdmin && (
          <span className="ml-2 align-middle inline-block rounded-full bg-[var(--accent)] text-white text-[10px] font-medium px-1.5 py-0.5 font-data">
            ADMIN
          </span>
        )}
      </p>
      <CountdownTimer expiresAt={expiresAt} isPermanent={permanent} />

      <ul className="mt-2 text-xs text-[var(--ink-soft)] max-h-24 overflow-y-auto">
        {result.filenames.map((name, i) => (
          <li key={i} className="truncate">
            {name}
          </li>
        ))}
      </ul>

      {result.codeProof && <ShareCodeControl publicToken={result.publicToken} codeProof={result.codeProof} />}

      {qrDataUrl && (
        <div className="mt-3 flex justify-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qrDataUrl}
            alt="QR code linking to the crate"
            width={140}
            height={140}
            className="rounded bg-white p-2 border border-[var(--line)]"
          />
        </div>
      )}

      <p className="font-data text-xs text-[var(--ink-soft)] break-all mt-2">{result.shareUrl}</p>

      <div className="flex flex-wrap items-center gap-2 mt-3">
        <button
          onClick={copyLink}
          className="rounded-md border border-[var(--accent)] text-[var(--accent)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent)] hover:text-white transition-colors"
        >
          {copied ? "Copied!" : "Copy link"}
        </button>
        <button
          onClick={downloadQr}
          className="rounded-md border border-[var(--accent)] text-[var(--accent)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent)] hover:text-white transition-colors"
        >
          Save QR
        </button>
        {!permanent && result.isAdmin && (
          <KeepPermanentlyControl
            publicToken={result.publicToken}
            onPromoted={() => {
              setPermanent(true);
              setExpiresAt(null);
            }}
          />
        )}
      </div>
    </div>
  );
}

export function UploadForm() {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [expirationChoice, setExpirationChoice] = useState<string>(String(ALLOWED_EXPIRATIONS_MINUTES[0]));
  const [customAmount, setCustomAmount] = useState<number>(2);
  const [customUnit, setCustomUnit] = useState<CustomUnit>("hours");
  const [downloadsChoice, setDownloadsChoice] = useState<string>("");
  const [customDownloads, setCustomDownloads] = useState<number>(20);
  const [showAdminField, setShowAdminField] = useState(false);
  const [adminCode, setAdminCode] = useState("");
  const [showAdminModal, setShowAdminModal] = useState(false);
  const [modalCode, setModalCode] = useState("");
  const [zipProgress, setZipProgress] = useState<number | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState<string | null>(null);
  const [bannedUntil, setBannedUntil] = useState<string | null>(null);
  const [capacity, setCapacity] = useState<Capacity | null>(null);
  const [groupResult, setGroupResult] = useState<GroupResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    fetch("/api/capacity")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setCapacity(data);
      })
      .catch(() => {
        // capacity check failing shouldn't block the form — /api/upload/init
        // enforces the real limit server-side regardless.
      });
  }, []);

  useEffect(() => {
    // capacity arrives asynchronously from /api/capacity, so there's no way
    // to compute this as initial state — it has to react to the fetch
    // resolving.
    if (capacity?.status === "near_full") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpirationChoice(String(NEAR_FULL_EXPIRATION_MINUTES));
    }
  }, [capacity]);

  // Restore the last batch's results if the visitor consented and it hasn't
  // expired — so switching tabs, or an accidental refresh, doesn't lose a
  // link/QR they haven't copied yet. Nothing is written unless consent was
  // given (see components/ConsentBanner.tsx); this reads sessionStorage
  // only, never a real HTTP cookie sent to the server.
  useEffect(() => {
    if (!hasConsent()) return;
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const saved: FileResult[] = JSON.parse(raw);
      const stillValid = saved.filter(
        (r) => r.isPermanent || (r.expiresAt && new Date(r.expiresAt).getTime() > Date.now())
      );
      if (stillValid.length === 0) {
        sessionStorage.removeItem(SESSION_KEY);
        return;
      }
      // sessionStorage is browser-only and unavailable during SSR, so this
      // restore can only happen after mount — an effect is the right tool.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQueue(
        stillValid.map((r) => ({
          id: r.publicToken,
          file: new File([], r.filename),
          status: "done" as const,
          result: r,
        }))
      );
      setStage("ready");
    } catch {
      // corrupt/unavailable storage is non-fatal — just skip restore
    }
  }, []);

  const addFiles = useCallback((incoming: FileList | File[]) => {
    setError(null);
    const incomingArr = Array.from(incoming);
    setQueue((prev) => {
      const room = MAX_FILES_PER_BATCH - prev.length;
      if (room <= 0) {
        setError(`You can send at most ${MAX_FILES_PER_BATCH} files at once.`);
        return prev;
      }
      const oversized = incomingArr.filter((f) => f.size > MAX_FILE_SIZE_BYTES);
      const accepted = incomingArr.filter((f) => f.size <= MAX_FILE_SIZE_BYTES).slice(0, room);

      if (oversized.length > 0) {
        setError(
          `${oversized.length} file${oversized.length > 1 ? "s exceed" : " exceeds"} the ${MAX_FILE_SIZE_BYTES / 1_000_000} MB limit and ${oversized.length > 1 ? "were" : "was"} skipped.`
        );
      } else if (incomingArr.length > room) {
        setError(`Only ${room} more file${room === 1 ? "" : "s"} could be added (${MAX_FILES_PER_BATCH} max).`);
      }

      return [
        ...prev,
        ...accepted.map((file) => ({
          id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`,
          file,
          status: "queued" as const,
        })),
      ];
    });
  }, []);

  function removeFile(id: string) {
    setQueue((prev) => prev.filter((q) => q.id !== id));
  }

  function resolveExpiresMinutes(): number | null {
    if (expirationChoice !== CUSTOM) return Number(expirationChoice);
    const raw = Math.round(customAmount * UNIT_MINUTES[customUnit]);
    if (!Number.isFinite(raw) || raw < MIN_EXPIRATION_MINUTES) return null;
    return raw;
  }

  /** null = unlimited (valid); undefined = an invalid custom value was entered. */
  function resolveMaxDownloads(): number | null | undefined {
    if (downloadsChoice === "") return null;
    if (downloadsChoice !== CUSTOM) return Number(downloadsChoice);
    if (
      !Number.isFinite(customDownloads) ||
      !Number.isInteger(customDownloads) ||
      customDownloads < MIN_DOWNLOADS_LIMIT ||
      customDownloads > MAX_DOWNLOADS_LIMIT
    ) {
      return undefined;
    }
    return customDownloads;
  }

  /** Whether the current form selections would need a valid admin code to go through. */
  function needsAdminCode(): boolean {
    const resolvedExpires = resolveExpiresMinutes();
    return resolvedExpires !== null && resolvedExpires > MAX_EXPIRATION_MINUTES;
  }

  async function uploadOne(
    item: QueueItem,
    expiresMinutes: number,
    maxDownloads: number | null,
    group?: { groupToken: string; groupUploadKey: string },
    suppliedAdminCode = adminCode
  ): Promise<QueueItem> {
    try {
      const initRes = await fetch("/api/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: item.file.name,
          mimeType: item.file.type || "application/octet-stream",
          sizeBytes: item.file.size,
          expiresMinutes,
          maxDownloads,
          adminCode: suppliedAdminCode.trim() || undefined,
          ...group,
        }),
      });

      if (initRes.status === 403) {
        const body = await initRes.json().catch(() => ({}));
        if (body.bannedUntil) {
          throw Object.assign(new Error("banned"), { bannedUntil: body.bannedUntil });
        }
        throw new Error(body.error || "Request rejected.");
      }

      if (!initRes.ok) {
        const body = await initRes.json().catch(() => ({}));
        throw new Error(body.error || "Could not start upload.");
      }

      const init = await initRes.json();

      await uploadFileWithProgress(init.upload, item.file, (fraction) => {
        setQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, progress: fraction } : q)));
      });

      const confirmRes = await fetch("/api/upload/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId: init.uploadId }),
      });
      if (!confirmRes.ok) {
        const body = await confirmRes.json().catch(() => ({}));
        throw new Error(body.error || "Could not confirm upload.");
      }
      const confirmed = await confirmRes.json();

      return {
        ...item,
        status: "done",
        result: {
          shareUrl: init.shareUrl,
          publicToken: init.publicToken,
          filename: item.file.name,
          expiresAt: confirmed.expiresAt,
          isPermanent: false,
          isAdmin: !!init.isAdmin,
          codeProof: init.codeProof,
        },
      };
    } catch (err) {
      if (err instanceof Error && "bannedUntil" in err) throw err;
      return {
        ...item,
        status: "error",
        error: err instanceof Error ? err.message : "Something went wrong.",
      };
    }
  }

  function saveResults(results: FileResult[]) {
    if (!hasConsent() || results.length === 0) return;
    const saved = results.map(({ shareUrl, publicToken, filename, expiresAt, isPermanent, isAdmin }) =>
      ({ shareUrl, publicToken, filename, expiresAt, isPermanent, isAdmin })
    );
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
    } catch {
      // storage unavailable — non-fatal
    }
    addToHistory(saved.map((r) => ({ ...r, createdAt: new Date().toISOString() })));
  }

  async function handleZipUpload(expiresMinutes: number, maxDownloads: number | null) {
    setZipProgress(0);
    let zipBlob: Blob;
    try {
      zipBlob = await zipFiles(
        queue.map((q) => ({ name: q.file.name, file: q.file })),
        (fraction) => setZipProgress(fraction)
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the zip file.");
      setZipProgress(null);
      setStage("idle");
      return;
    }
    setZipProgress(null);

    const zipName = `file-link-${new Date().toISOString().slice(0, 10)}-${queue.length}-files.zip`;
    const zipFile = new File([zipBlob], zipName, { type: "application/zip" });
    const zipItem: QueueItem = { id: "zip-bundle", file: zipFile, status: "uploading" };
    setQueue([zipItem]);

    let done: QueueItem;
    try {
      done = await uploadOne(zipItem, expiresMinutes, maxDownloads);
    } catch (err) {
      const banned = (err as { bannedUntil?: string }).bannedUntil ?? null;
      setBannedUntil(banned);
      setStage("banned");
      return;
    }
    setQueue([done]);

    if (done.status === "done" && done.result) saveResults([done.result]);
    setStage("ready");
  }

  async function handleGroupUpload(expiresMinutes: number, maxDownloads: number | null) {
    let groupToken: string;
    let groupUploadKey: string;
    let shareUrl: string;
    let codeProof: string | undefined;
    try {
      const res = await fetch("/api/upload/group-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminCode: adminCode.trim() || undefined }),
      });
      if (res.status === 403) {
        const body = await res.json().catch(() => ({}));
        if (body.bannedUntil) {
          setBannedUntil(body.bannedUntil);
          setStage("banned");
          return;
        }
        throw new Error(body.error || "Request rejected.");
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Could not start this crate.");
      }
      const data = await res.json();
      groupToken = data.groupToken;
      groupUploadKey = data.groupUploadKey;
      shareUrl = data.shareUrl;
      codeProof = data.codeProof;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start this crate.");
      setStage("idle");
      return;
    }

    setQueue((prev) => prev.map((q) => ({ ...q, status: "uploading" as const, progress: 0 })));

    const pending = [...queue];
    const results: QueueItem[] = [];
    let cursor = 0;
    let hitBan = false;

    async function worker() {
      while (cursor < pending.length && !hitBan) {
        const idx = cursor++;
        try {
          const done = await uploadOne(pending[idx], expiresMinutes, maxDownloads, { groupToken, groupUploadKey });
          results[idx] = done;
          setQueue((prev) => prev.map((q) => (q.id === done.id ? done : q)));
        } catch (err) {
          hitBan = true;
          const banned = (err as { bannedUntil?: string }).bannedUntil ?? null;
          setBannedUntil(banned);
          setStage("banned");
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));

    if (hitBan) return;

    const finalResults = results.filter((r): r is QueueItem => !!r && r.status === "done" && !!r.result);
    if (finalResults.length === 0) {
      setError("None of the files in this crate could be sent.");
      setStage("ready");
      return;
    }

    // Re-sync every file's expiry to this moment — everything in the crate
    // just finished uploading, so the shared countdown should start now,
    // not at whichever individual file confirmed first. Best-effort: if
    // this fails, each file just keeps the slightly earlier expiry its own
    // confirm already gave it.
    let syncedExpiresAt = finalResults[0].result!.expiresAt;
    try {
      const finalizeRes = await fetch("/api/upload/group-finalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupToken, groupUploadKey }),
      });
      if (finalizeRes.ok) {
        const finalized = await finalizeRes.json();
        syncedExpiresAt = finalized.expiresAt;
      }
    } catch {
      // non-fatal — fall back to the first file's own expiry
    }

    const group: GroupResult = {
      shareUrl,
      publicToken: groupToken,
      filenames: finalResults.map((r) => r.result!.filename),
      expiresAt: syncedExpiresAt,
      isPermanent: false,
      isAdmin: finalResults[0].result!.isAdmin,
      codeProof,
    };
    setGroupResult(group);
    saveResults([
      {
        shareUrl: group.shareUrl,
        publicToken: group.publicToken,
        filename: `${group.filenames.length} files`,
        expiresAt: group.expiresAt,
        isPermanent: group.isPermanent,
        isAdmin: group.isAdmin,
      },
    ]);
    setStage("ready");
  }

  async function proceedUpload(mode: "zip" | "separate" | "group", suppliedAdminCode = adminCode) {
    const resolvedExpires = resolveExpiresMinutes();
    const resolvedDownloads = resolveMaxDownloads();
    if (resolvedExpires === null || resolvedDownloads === undefined) {
      // Already validated in handleUpload before reaching "choosing"; this
      // is just type narrowing back to non-null for TypeScript.
      setStage("idle");
      return;
    }
    const expiresMinutes: number = resolvedExpires;
    const maxDownloads: number | null = resolvedDownloads;

    setStage("uploading");

    if (mode === "zip") {
      await handleZipUpload(expiresMinutes, maxDownloads);
      return;
    }

    if (mode === "group") {
      await handleGroupUpload(expiresMinutes, maxDownloads);
      return;
    }

    setQueue((prev) => prev.map((q) => ({ ...q, status: "uploading" as const, progress: 0 })));

    const pending = [...queue];
    const results: QueueItem[] = [];
    let cursor = 0;
    let hitBan = false;

    async function worker() {
      while (cursor < pending.length && !hitBan) {
        const idx = cursor++;
        try {
          const done = await uploadOne(pending[idx], expiresMinutes, maxDownloads, undefined, suppliedAdminCode);
          results[idx] = done;
          setQueue((prev) => prev.map((q) => (q.id === done.id ? done : q)));
        } catch (err) {
          hitBan = true;
          const banned = (err as { bannedUntil?: string }).bannedUntil ?? null;
          setBannedUntil(banned);
          setStage("banned");
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));

    if (hitBan) return;

    const finalResults = results.filter((r): r is QueueItem => !!r && r.status === "done");
    saveResults(finalResults.map((r) => r.result!));

    setStage("ready");
  }

  function handleUpload(suppliedAdminCode = adminCode) {
    if (queue.length === 0) return;
    if (resolveExpiresMinutes() === null) {
      setError("Enter a valid custom expiration.");
      return;
    }
    if (resolveMaxDownloads() === undefined) {
      setError("Enter a valid custom download limit.");
      return;
    }
    setError(null);

    if (needsAdminCode() && !suppliedAdminCode.trim()) {
      setModalCode("");
      setShowAdminModal(true);
      return;
    }

    if (queue.length > 1) {
      setStage("choosing");
      return;
    }

    proceedUpload("separate", suppliedAdminCode);
  }

  function reset() {
    setQueue([]);
    setStage("idle");
    setError(null);
    setZipProgress(null);
    setGroupResult(null);
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore
    }
  }

  const customExpiresTooLong = (() => {
    if (expirationChoice !== CUSTOM) return false;
    const raw = Math.round(customAmount * UNIT_MINUTES[customUnit]);
    return Number.isFinite(raw) && raw > MAX_EXPIRATION_MINUTES;
  })();

  if (stage === "banned") {
    const until = bannedUntil ? new Date(bannedUntil).toLocaleString() : null;
    return (
      <div className="text-center py-4">
        <p className="font-display text-2xl text-[var(--accent)]">TEMPORARILY BLOCKED</p>
        <p className="text-sm text-[var(--ink-soft)] mt-2">
          This connection has been temporarily banned for repeated abuse of upload limits.
          {until ? ` You can try again after ${until}.` : ""}
        </p>
      </div>
    );
  }

  if (stage === "choosing") {
    return (
      <div className="text-center py-2 flex flex-col gap-4">
        <p className="font-display text-2xl text-[var(--ink)]">How should we send them?</p>
        <p className="text-sm text-[var(--ink-soft)]">{queue.length} files selected.</p>
        <div className="flex flex-col gap-2.5">
          <button
            onClick={() => proceedUpload("group")}
            className="w-full rounded-md bg-[var(--accent)] text-white font-medium py-3 hover:bg-[var(--accent-hover)] transition-colors"
          >
            One transfer · files stay separate
          </button>
          <button
            onClick={() => proceedUpload("zip")}
            className="w-full rounded-md border border-[var(--accent)] text-[var(--accent)] font-medium py-3 hover:bg-[var(--accent)] hover:text-white transition-colors"
          >
            One transfer · bundle as ZIP
          </button>
          <button
            onClick={() => proceedUpload("separate")}
            className="w-full rounded-md border border-[var(--accent)] text-[var(--accent)] font-medium py-3 hover:bg-[var(--accent)] hover:text-white transition-colors"
          >
            {queue.length} separate transfers
          </button>
        </div>
        <button onClick={() => setStage("idle")} className="text-xs text-[var(--ink-soft)] underline">
          Back
        </button>
      </div>
    );
  }

  if (capacity?.status === "full" && stage === "idle") {
    return (
      <div className="text-center py-4">
        <p className="font-display text-2xl text-[var(--accent)]">SERVER FULL</p>
        <p className="text-sm text-[var(--ink-soft)] mt-2">
          File Link is out of storage space right now. Files expire and get cleaned up
          automatically over time, freeing up room — please check back in a while.
        </p>
      </div>
    );
  }

  if (stage === "ready" && groupResult) {
    return (
      <div className="flex flex-col gap-4">
        <p className="font-display text-2xl text-[var(--ink)]">Transfer ready</p>
        <GroupResultCard result={groupResult} />
        {error && <p className="text-sm text-[var(--accent)] text-center">{error}</p>}
        <button onClick={reset} className="text-xs text-[var(--ink-soft)] underline text-center mt-1">
          Send more files
        </button>
      </div>
    );
  }

  if (stage === "ready") {
    const done = queue.filter((q) => q.status === "done" && q.result);
    const failed = queue.filter((q) => q.status === "error");
    return (
      <div className="flex flex-col gap-4">
        <p className="font-display text-2xl text-[var(--ink)]">
          {done.length > 1 ? "Transfers ready" : done.length === 1 ? "Transfer ready" : "Upload failed"}
        </p>

        <div className={`flex flex-col gap-3 ${done.length > 1 ? "max-h-[640px] overflow-y-auto pr-1" : ""}`}>
          {done.map((item) => (
            <ResultRow key={item.id} result={item.result!} />
          ))}
        </div>

        {failed.length > 0 && (
          <div className="text-center">
            <p className="text-sm text-[var(--accent)]">
              {failed.length} file{failed.length > 1 ? "s" : ""} failed to send:
            </p>
            {failed.map((item) => (
              <p key={item.id} className="text-xs text-[var(--ink-soft)]">
                {item.file.name} — {item.error}
              </p>
            ))}
          </div>
        )}

        <button onClick={reset} className="text-xs text-[var(--ink-soft)] underline text-center mt-1">
          Send more files
        </button>
      </div>
    );
  }

  const uploading = stage === "uploading";

  return (
    <div className="flex flex-col gap-5">
      {showAdminModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="surface rounded-xl p-6 w-full max-w-xs text-center">
            <p className="font-display text-xl text-[var(--accent)]">ADMIN CODE NEEDED</p>
            <p className="text-xs text-[var(--ink-soft)] mt-2">
              An expiration over {Math.floor(MAX_EXPIRATION_MINUTES / (24 * 60))} days needs an admin code.
            </p>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label="Authenticator code"
              autoFocus
              placeholder="6-digit code"
              value={modalCode}
              onChange={(e) => setModalCode(e.target.value)}
              className="mt-3 w-full bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm font-data text-center"
            />
            <div className="flex gap-2 mt-3">
              <button
                onClick={() => setShowAdminModal(false)}
                className="flex-1 rounded-md border border-[var(--line)] py-2 text-sm font-medium hover:border-[var(--accent)] transition-colors"
              >
                Cancel upload
              </button>
              <button
                onClick={() => {
                  setAdminCode(modalCode);
                  setShowAdminField(true);
                  setShowAdminModal(false);
                  handleUpload(modalCode);
                }}
                disabled={!/^\d{6}$/.test(modalCode.replace(/\s/g, ""))}
                className="flex-1 rounded-md bg-[var(--accent)] text-white py-2 text-sm font-medium hover:bg-[var(--accent-hover)] transition-colors disabled:opacity-40"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files);
        }}
        onClick={() => fileInputRef.current?.click()}
        className={
          queue.length > 0
            ? `rounded-lg border-2 border-dashed flex items-center justify-center gap-2 cursor-pointer transition-colors text-center px-4 py-3 ${
                dragActive
                  ? "border-[var(--accent)] bg-[var(--accent)]/5"
                  : "border-[var(--ink)]/20 hover:border-[var(--accent)]/50"
              }`
            : `h-36 sm:h-40 rounded-xl border-2 border-dashed flex flex-col items-center justify-center cursor-pointer transition-colors text-center px-4 ${
                dragActive
                  ? "border-[var(--accent)] bg-[var(--accent)]/5"
                  : "border-[var(--ink)]/25 hover:border-[var(--accent)]/50"
              }`
        }
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        {queue.length > 0 ? (
          <p className="text-sm font-medium text-[var(--accent)]">+ Add more files</p>
        ) : (
          <>
            <p className="font-medium">Drop files here</p>
            <p className="text-sm text-[var(--ink-soft)]">
              or tap to browse · up to {MAX_FILES_PER_BATCH} files · {MAX_FILE_SIZE_BYTES / 1_000_000} MB each
            </p>
          </>
        )}
      </div>

      {queue.length > 0 && (
        <div className="flex flex-col gap-2 max-h-48 overflow-y-auto pr-1">
          {queue.map((item) => (
            <div
              key={item.id}
              className={`rounded-md border px-3 py-2 text-sm transition-colors ${
                item.status === "done"
                  ? "border-[var(--accent)]/40 bg-[var(--accent)]/5"
                  : item.status === "error"
                    ? "border-[var(--accent)] bg-[var(--accent)]/10"
                    : "border-[var(--line)] bg-white/80"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 min-w-0">
                  <QueueStatusIcon item={item} />
                  <span className="truncate">{item.file.name}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="text-xs text-[var(--ink-soft)] font-data">
                    {formatBytes(item.file.size)}
                  </span>
                  {!uploading && (
                    <button
                      onClick={() => removeFile(item.id)}
                      aria-label={`Remove ${item.file.name}`}
                      className="text-[var(--ink-soft)] hover:text-[var(--accent)]"
                    >
                      ×
                    </button>
                  )}
                </span>
              </div>
              {item.status === "uploading" && item.file.size > LARGE_FILE_BYTES && (
                <div className="mt-1.5">
                  <div className="h-1 rounded-full bg-[var(--line)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--accent)] transition-all"
                      style={{ width: `${Math.round((item.progress ?? 0) * 100)}%` }}
                    />
                  </div>
                  <p className="text-[10px] text-[var(--ink-soft)] mt-0.5">
                    Large file — this may take a while ({Math.round((item.progress ?? 0) * 100)}%)
                  </p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {zipProgress !== null && (
        <div>
          <div className="h-1.5 rounded-full bg-[var(--line)] overflow-hidden">
            <div
              className="h-full bg-[var(--accent)] transition-all"
              style={{ width: `${Math.round(zipProgress * 100)}%` }}
            />
          </div>
          <p className="text-xs text-[var(--ink-soft)] mt-1">
            Compressing… {Math.round(zipProgress * 100)}%
          </p>
        </div>
      )}

      <div className="flex flex-col gap-4">
        <div>
          <div className="text-sm mb-1.5">Expires</div>
          {capacity?.status === "near_full" ? (
            <>
              <div className="w-full bg-[var(--line)]/40 border border-[var(--line)] rounded-md px-3 py-2 text-sm text-[var(--ink-soft)]">
                10 minutes (fixed)
              </div>
              <p className="text-xs text-[var(--accent)] mt-1.5">
                We&apos;re low on storage space, so only the shortest expiration is available
                right now. Check back later for longer durations.
              </p>
            </>
          ) : (
            <>
              <select
                value={expirationChoice}
                onChange={(e) => setExpirationChoice(e.target.value)}
                className="w-full bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm"
              >
                {ALLOWED_EXPIRATIONS_MINUTES.map((m) => (
                  <option key={m} value={m}>
                    {EXPIRATION_LABELS[m]}
                  </option>
                ))}
                <option value={CUSTOM}>Custom…</option>
              </select>

              {expirationChoice === CUSTOM && (
                <div className="mt-2">
                  <div className="flex gap-2">
                    <input
                      type="number"
                      min={MIN_EXPIRATION_MINUTES}
                      value={customAmount}
                      onChange={(e) => setCustomAmount(Number(e.target.value))}
                      className="w-20 bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm font-data"
                    />
                    <select
                      value={customUnit}
                      onChange={(e) => setCustomUnit(e.target.value as CustomUnit)}
                      className="flex-1 bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm"
                    >
                      <option value="minutes">Minutes</option>
                      <option value="hours">Hours</option>
                      <option value="days">Days</option>
                    </select>
                  </div>
                  <p className="text-xs text-[var(--ink-soft)] mt-1">
                    Up to {Math.floor(MAX_EXPIRATION_MINUTES / (24 * 60))} days without an admin code.
                  </p>
                  {customExpiresTooLong && (
                    <p className="text-xs text-[var(--accent)] mt-1">
                      Exceeds the standard {Math.floor(MAX_EXPIRATION_MINUTES / (24 * 60))}-day limit
                      — an admin code will be required to ship this.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div>
          <div className="text-sm mb-1.5">Downloads</div>
          <select
            value={downloadsChoice}
            onChange={(e) => setDownloadsChoice(e.target.value)}
            className="w-full bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm"
          >
            <option value="">Unlimited</option>
            {ALLOWED_MAX_DOWNLOADS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
            <option value={CUSTOM}>Custom…</option>
          </select>

          {downloadsChoice === CUSTOM && (
            <input
              type="number"
              min={MIN_DOWNLOADS_LIMIT}
              max={MAX_DOWNLOADS_LIMIT}
              value={customDownloads}
              onChange={(e) => setCustomDownloads(Number(e.target.value))}
              className="mt-2 w-full bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm font-data"
            />
          )}
        </div>

        <div>
          {showAdminField ? (
            <div>
              <div className="text-sm mb-1.5">Admin code</div>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                aria-label="Authenticator code"
                placeholder="6-digit code"
                value={adminCode}
                onChange={(e) => setAdminCode(e.target.value)}
                className="w-full bg-white border border-[var(--line)] rounded-md px-3 py-2 text-sm font-data"
              />
              <p className="text-xs text-[var(--ink-soft)] mt-1">
                Unlocks a longer expiration for this batch.
              </p>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowAdminField(true)}
              className="text-xs text-[var(--ink-soft)] underline"
            >
              Have an admin code? (optional)
            </button>
          )}
        </div>
      </div>

      {error && <p className="text-sm text-[var(--danger)] text-center" role="alert">{error}</p>}

      <button
        onClick={() => handleUpload()}
        disabled={queue.length === 0 || uploading}
        className="w-full rounded-md bg-[var(--accent)] text-white font-medium py-3 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[var(--accent-hover)] transition-colors"
      >
        {uploading
          ? zipProgress !== null
            ? "Compressing…"
            : "Uploading…"
          : queue.length > 1
            ? `Send ${queue.length} files`
            : "Send file"}
      </button>
    </div>
  );
}
