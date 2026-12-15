"use client";

import { useEffect, useRef, useState } from "react";
import { generateQrDataUrl } from "@/lib/qr";
import {
  ALLOWED_EXPIRATIONS_MINUTES,
  ALLOWED_MAX_DOWNLOADS,
  EXPIRATION_LABELS,
  MAX_DOWNLOADS_LIMIT,
  MAX_EXPIRATION_MINUTES,
  MAX_EXPIRATION_MINUTES_ADMIN,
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
import type { UploadTarget } from "@/lib/types";
import { isSupportedFilename, SUPPORTED_FILE_ACCEPT, UNSUPPORTED_FILE_MESSAGE } from "@/lib/file-formats";
import { matchesFileFormat } from "@/lib/file-preflight";
import { CountdownTimer } from "./CountdownTimer";
import { StatsToggle } from "./StatsToggle";
import { ShareCodeControl } from "./ShareCodeControl";

type Stage = "idle" | "authorizing" | "uploading" | "ready" | "banned";
type UploadMode = "group" | "zip" | "separate";
const CUSTOM = "custom" as const;
const CONCURRENCY = 3;
const SESSION_KEY = "cratelink:lastResults";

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
  filenames?: string[];
  expiresAt: string | null;
  isPermanent: boolean;
  isAdmin: boolean;
  codeProof?: string;
}

interface UploadGroup {
  groupToken: string;
  groupUploadKey: string;
  shareUrl: string;
  codeProof?: string;
}

interface AdminAuthorization {
  adminGrant: string;
  group: UploadGroup | null;
}

interface UploadInit {
  uploadId: string;
  upload: UploadTarget;
  shareUrl: string;
  publicToken: string;
  isAdmin: boolean;
  codeProof?: string;
}

class UploadRequestError extends Error {
  constructor(message: string, readonly status: number, readonly bannedUntil?: string, readonly code?: string) {
    super(message);
  }
}

async function uploadRequest<T>(
  action: string,
  payload: Record<string, unknown>,
  fallback: string,
  retry = false,
  timeout = 20_000,
): Promise<T> {
  try {
    const response = await fetch(`/api/upload/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new UploadRequestError(body.error || fallback, response.status, body.bannedUntil, body.code);
    }
    return await response.json();
  } catch (error) {
    if (retry && (!(error instanceof UploadRequestError) || error.status >= 500)) {
      return uploadRequest<T>(action, payload, fallback, false, timeout);
    }
    if (error instanceof UploadRequestError) throw error;
    throw new Error(fallback);
  }
}

async function confirmScannedUpload(uploadId: string) {
  const deadline = Date.now() + 3 * 60_000;
  while (Date.now() < deadline) {
    const result = await uploadRequest<{ expiresAt?: string; status?: "scanning" }>(
      "confirm", { uploadId }, "Could not check the file. Retry this file to check it again.", true, 185_000,
    );
    if (result.expiresAt && result.status !== "scanning") return result.expiresAt;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error("The scan is taking longer than expected. Retry this file to check it again.");
}

type QueueStatus = "queued" | "uploading" | "scanning" | "done" | "error";

interface QueueItem {
  id: string;
  file: File;
  status: QueueStatus;
  progress?: number;
  error?: string;
  blocked?: boolean;
  pendingUpload?: UploadInit;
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

function normalizeAuthenticatorCode(code: string): string {
  return code.replace(/\s/g, "");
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
  if (item.status === "uploading" || item.status === "scanning") {
    return (
      <span
        className="inline-block w-3 h-3 rounded-full border-2 border-[var(--accent)] border-t-transparent animate-spin"
        aria-label={item.status === "scanning" ? "Checking file" : "Uploading"}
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
    const adminCode = normalizeAuthenticatorCode(code);
    if (busy || !/^\d{6}$/.test(adminCode)) return;
    setBusy(true);
    setCode("");
    setError(null);
    try {
      const res = await fetch(`/api/keep-permanent/${publicToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminCode }),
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
    <form className="flex flex-col gap-1.5 w-full" onSubmit={(event) => { event.preventDefault(); void confirm(); }}>
      <p className="text-xs text-[var(--ink-soft)]">Enter a current authenticator code to keep this transfer permanently.</p>
      <div className="flex gap-2">
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="Authenticator code"
          placeholder="6-digit code"
          value={code}
          disabled={busy}
          autoFocus
          onChange={(e) => setCode(e.target.value)}
          className="flex-1 bg-white border border-[var(--line)] rounded-md px-2.5 py-1.5 text-xs font-data"
        />
        <button
          type="submit"
          disabled={busy || !/^\d{6}$/.test(normalizeAuthenticatorCode(code))}
          className="rounded-md bg-[var(--accent)] text-white px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent-hover)] transition-colors disabled:opacity-50"
        >
          {busy ? "Verifying…" : "Confirm"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setOpen(false);
            setCode("");
            setError(null);
          }}
          className="text-xs text-[var(--ink-soft)] underline"
        >
          Cancel
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
    </form>
  );
}

function ResultRow({ result }: { result: FileResult }) {
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [showQr, setShowQr] = useState(true);
  const [permanent, setPermanent] = useState(result.isPermanent);
  const [expiresAt, setExpiresAt] = useState(result.expiresAt);
  const [copyError, setCopyError] = useState(false);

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
      setCopyError(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError(true);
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

      {result.filenames && (
        <ul className="mt-2 max-h-24 overflow-y-auto text-xs text-[var(--ink-soft)]">
          {result.filenames.map((name, index) => <li key={index} className="truncate">{name}</li>)}
        </ul>
      )}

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

      <a href={result.shareUrl} target="_blank" rel="noreferrer" className="block font-data text-xs text-[var(--ink-soft)] break-all mt-2 hover:underline">{result.shareUrl}</a>
      {copyError && <p role="status" className="mt-2 text-xs text-[var(--ink-soft)]">Select the link to copy it manually.</p>}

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

      {!result.filenames && (
        <div className="mt-3">
          <StatsToggle token={result.publicToken} />
        </div>
      )}
    </div>
  );
}

export function UploadForm() {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [mode, setMode] = useState<UploadMode>("group");
  const [expirationChoice, setExpirationChoice] = useState<string>(String(ALLOWED_EXPIRATIONS_MINUTES[0]));
  const [customAmount, setCustomAmount] = useState<number>(2);
  const [customUnit, setCustomUnit] = useState<CustomUnit>("hours");
  const [downloadsChoice, setDownloadsChoice] = useState<string>("");
  const [customDownloads, setCustomDownloads] = useState<number>(20);
  const [showAdminField, setShowAdminField] = useState(false);
  const [adminCode, setAdminCode] = useState("");
  const [adminError, setAdminError] = useState<string | null>(null);
  const [zipProgress, setZipProgress] = useState<number | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState<string | null>(null);
  const [bannedUntil, setBannedUntil] = useState<string | null>(null);
  const [capacity, setCapacity] = useState<Capacity | null>(null);
  const [results, setResults] = useState<FileResult[]>([]);
  const [pendingGroup, setPendingGroup] = useState<{ group: UploadGroup; result: FileResult } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [checkingSelection, setCheckingSelection] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const adminCodeRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    fetch("/api/capacity")
      .then((response) => response.ok ? response.json() : null)
      .then((data) => { if (data) setCapacity(data); })
      .catch(() => { /* The upload API enforces capacity independently. */ });
  }, []);

  useEffect(() => {
    if (!hasConsent()) return;
    try {
      const saved: FileResult[] = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "[]");
      const active = saved.filter((result) => result.isPermanent || (
        result.expiresAt !== null && Date.parse(result.expiresAt) > Date.now()
      ));
      if (active.length) {
        // Session storage is only available after hydration.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setResults(active);
        setStage("ready");
      } else {
        sessionStorage.removeItem(SESSION_KEY);
      }
    } catch {
      // An unavailable or corrupted session shouldn't prevent a new transfer.
    }
  }, []);

  useEffect(() => {
    if (stage === "idle" && adminError) adminCodeRef.current?.focus();
  }, [stage, adminError]);

  const nearFull = capacity?.status === "near_full" && !showAdminField;
  const resolvedExpires = nearFull
    ? NEAR_FULL_EXPIRATION_MINUTES
    : expirationChoice === CUSTOM
      ? Math.round(customAmount * UNIT_MINUTES[customUnit])
      : Number(expirationChoice);
  const needsAdmin = resolvedExpires > MAX_EXPIRATION_MINUTES;
  const useAdmin = needsAdmin || showAdminField;
  const resumeScans = queue.length > 0 && queue.every((item) => item.pendingUpload);

  async function addFiles(incoming: FileList) {
    if (inFlight.current) return;
    const files = Array.from(incoming);
    const empty = files.filter((file) => file.size === 0).length;
    const oversized = files.filter((file) => file.size > MAX_FILE_SIZE_BYTES).length;
    const unsupported = files.filter((file) => !isSupportedFilename(file.name));
    const eligible = files.filter((file) => file.size > 0 && file.size <= MAX_FILE_SIZE_BYTES && isSupportedFilename(file.name));
    const notices = [];
    if (empty) notices.push(`${empty} empty file${empty === 1 ? "" : "s"} skipped.`);
    if (oversized) notices.push(`${oversized} file${oversized === 1 ? "" : "s"} over ${MAX_FILE_SIZE_BYTES / 1_000_000} MB skipped.`);
    if (unsupported.length) notices.push(`${unsupported.length} unsupported file${unsupported.length === 1 ? "" : "s"} skipped. ${UNSUPPORTED_FILE_MESSAGE}`);
    const room = Math.max(0, MAX_FILES_PER_BATCH - queue.length);
    const candidates = eligible.slice(0, room);
    if (candidates.length < eligible.length) notices.push(`You can send up to ${MAX_FILES_PER_BATCH} files at once.`);

    inFlight.current = true;
    setCheckingSelection(true);
    try {
      const checks = await Promise.all(candidates.map(matchesFileFormat));
      const accepted = candidates.filter((_file, index) => checks[index]);
      const mismatched = candidates.length - accepted.length;
      if (mismatched) notices.push(`${mismatched} file${mismatched === 1 ? "" : "s"} did not match the indicated format.`);
      setError(notices.join(" ") || null);
      setQueue((current) => [...current, ...accepted.map((file): QueueItem => ({
        id: crypto.randomUUID(),
        file,
        status: "queued",
      }))]);
    } finally {
      inFlight.current = false;
      setCheckingSelection(false);
    }
  }

  function updateItem(item: QueueItem) {
    setQueue((current) => current.map((entry) => entry.id === item.id ? item : entry));
  }

  function saveResults(newResults: FileResult[]) {
    const nextResults = [...results, ...newResults];
    setResults(nextResults);
    if (!hasConsent()) return;

    // Keep the links, expiry, and bundle contents, but never store code-issuing proofs.
    const saved = nextResults.map(({ shareUrl, publicToken, filename, filenames, expiresAt, isPermanent, isAdmin }) =>
      ({ shareUrl, publicToken, filename, filenames, expiresAt, isPermanent, isAdmin })
    );
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
    } catch {
      // Storage may be blocked or full.
    }
    addToHistory(newResults.map(({ shareUrl, publicToken, filename, expiresAt, isPermanent }) =>
      ({ shareUrl, publicToken, filename, expiresAt, isPermanent, createdAt: new Date().toISOString() })
    ));
  }

  async function finalizeGroup(group: UploadGroup, result: FileResult) {
    setPendingGroup({ group, result });
    const { expiresAt } = await uploadRequest<{ expiresAt: string }>(
      "group-finalize", { groupToken: group.groupToken, groupUploadKey: group.groupUploadKey },
      "Could not prepare the shared link.", true,
    );
    saveResults([{ ...result, expiresAt }]);
    setPendingGroup(null);
  }

  async function retryGroup() {
    if (!pendingGroup || inFlight.current) return;
    inFlight.current = true;
    setError(null);
    setStage("uploading");
    try {
      await finalizeGroup(pendingGroup.group, pendingGroup.result);
    } catch {
      setError("Could not prepare the shared link. Try again to finish the transfer without re-uploading.");
    } finally {
      inFlight.current = false;
      setStage("ready");
    }
  }

  async function send() {
    if (!queue.length || inFlight.current) return;
    if (!Number.isFinite(resolvedExpires) || resolvedExpires < MIN_EXPIRATION_MINUTES || resolvedExpires > MAX_EXPIRATION_MINUTES_ADMIN) {
      setError(`Enter an expiration between ${MIN_EXPIRATION_MINUTES} minute and ${Math.floor(MAX_EXPIRATION_MINUTES_ADMIN / 1440)} days.`);
      return;
    }

    const maxDownloads = downloadsChoice === CUSTOM ? customDownloads : downloadsChoice ? Number(downloadsChoice) : null;
    if (maxDownloads !== null && (!Number.isInteger(maxDownloads) || maxDownloads < MIN_DOWNLOADS_LIMIT || maxDownloads > MAX_DOWNLOADS_LIMIT)) {
      setError("Enter a valid custom download limit.");
      return;
    }

    const code = normalizeAuthenticatorCode(adminCode);
    if (useAdmin && !resumeScans && !/^\d{6}$/.test(code)) {
      setAdminError("Enter a current six-digit authenticator code.");
      adminCodeRef.current?.focus();
      return;
    }

    inFlight.current = true;
    setError(null);
    setAdminError(null);
    const transferMode = queue.length === 1 || resumeScans ? "separate" : mode;
    let authorization: AdminAuthorization | undefined;
    if (useAdmin && !resumeScans) {
      setStage("authorizing");
      setAdminCode("");
      try {
        authorization = await uploadRequest<AdminAuthorization>("authorize", {
          adminCode: code,
          count: transferMode === "zip" ? 1 : queue.length,
          grouped: transferMode === "group",
          expiresMinutes: resolvedExpires,
          maxDownloads,
        }, "Could not verify the admin code. Try again.");
      } catch (error) {
        setAdminError(error instanceof Error ? error.message : "Could not verify the admin code. Try again.");
        setStage("idle");
        inFlight.current = false;
        return;
      }
    }

    setStage("uploading");
    let items = queue;
    let keepEditing = true;
    let ban: string | undefined;
    try {
      if (transferMode === "zip") {
        setZipProgress(0);
        const blob = await zipFiles(queue.map(({ file }) => ({ name: file.name, file })), setZipProgress);
        const zipFile = new File([blob], `file-link-${queue.length}-files.zip`, { type: "application/zip" });
        items = [{ id: crypto.randomUUID(), file: zipFile, status: "queued" }];
        setQueue(items);
        setZipProgress(null);
      }

      const group = authorization ? authorization.group : transferMode === "group"
        ? await uploadRequest<UploadGroup>("group-token", {}, "Could not start this transfer.")
        : null;
      keepEditing = false;
      const successful: FileResult[] = [];
      let cursor = 0;

      async function worker() {
        while (cursor < items.length && !ban) {
          const index = cursor++;
          const item = items[index];
          let pendingUpload = group ? undefined : item.pendingUpload;
          try {
            const init = pendingUpload ?? await uploadRequest<UploadInit>("init", {
              filename: item.file.name,
              mimeType: item.file.type || "application/octet-stream",
              sizeBytes: item.file.size,
              expiresMinutes: resolvedExpires,
              maxDownloads,
              adminGrant: authorization?.adminGrant,
              slot: authorization ? index : undefined,
              groupToken: group?.groupToken,
              groupUploadKey: group?.groupUploadKey,
            }, "Could not start upload.");
            if (!pendingUpload) {
              updateItem({ ...item, status: "uploading", progress: 0 });
              await uploadFileWithProgress(init.upload, item.file, (progress) => {
                updateItem({ ...item, status: "uploading", progress });
              });
              if (!group) pendingUpload = init;
            }
            updateItem({ ...item, status: "scanning" });
            const expiresAt = await confirmScannedUpload(init.uploadId);
            successful[index] = {
              shareUrl: init.shareUrl,
              publicToken: init.publicToken,
              filename: item.file.name,
              expiresAt,
              isPermanent: false,
              isAdmin: init.isAdmin,
              codeProof: init.codeProof,
            };
            updateItem({ ...item, status: "done" });
          } catch (error) {
            if (error instanceof UploadRequestError) {
              ban ??= error.bannedUntil;
              if (error.status === 409 && error.message.includes("low on storage")) setCapacity({ status: "near_full" });
            }
            updateItem({
              ...item,
              status: "error",
              error: error instanceof Error ? error.message : "Could not upload this file.",
              blocked: error instanceof UploadRequestError && (error.code === "malware" || error.code === "unsupported"),
              pendingUpload: error instanceof UploadRequestError && (error.status === 404 || error.status === 409) ? undefined : pendingUpload,
            });
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
      const completed = successful.filter(Boolean);
      if (group && completed.length > 0) {
        await finalizeGroup(group, {
          ...completed[0],
          shareUrl: group.shareUrl,
          publicToken: group.groupToken,
          filename: `${completed.length} ${completed.length === 1 ? "file" : "files"}`,
          filenames: completed.map((result) => result.filename),
          codeProof: group.codeProof,
        });
      } else if (completed.length > 0) {
        saveResults(completed);
      }
    } catch (error) {
      if (error instanceof UploadRequestError) ban ??= error.bannedUntil;
      setError(error instanceof Error ? error.message : "Could not send the transfer.");
    } finally {
      setZipProgress(null);
      setAdminCode("");
      inFlight.current = false;
      if (ban) setBannedUntil(ban);
      setStage(keepEditing ? (ban ? "banned" : "idle") : "ready");
    }
  }

  function startAgain(retryFailed: boolean) {
    setError(null);
    setAdminError(null);
    setPendingGroup(null);
    setStage("idle");
    if (retryFailed) {
      const retryable = queue.filter((item) => item.status === "error" && !item.blocked);
      const resume = retryable.every((item) => item.pendingUpload);
      setQueue(retryable.map(({ id, file, pendingUpload }) => ({ id, file, status: "queued", pendingUpload: resume ? pendingUpload : undefined })));
      return;
    }

    setQueue([]);
    setResults([]);
    setMode("group");
    setShowAdminField(false);
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Storage may be disabled.
    }
  }

  function retryAsAdmin() {
    setBannedUntil(null);
    setError(null);
    setShowAdminField(true);
    setQueue(queue.filter((item) => item.status !== "done").map(({ id, file }) => ({ id, file, status: "queued" })));
    setStage("idle");
  }

  if (stage === "banned") {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm text-[var(--danger)]">Uploads are temporarily blocked for this connection. Try again after {new Date(bannedUntil!).toLocaleString()}.</p>
        <button type="button" className="code-primary" onClick={retryAsAdmin}>Use admin code</button>
      </div>
    );
  }

  if (stage === "authorizing") {
    return <p role="status" className="font-display text-2xl">Verifying admin code…</p>;
  }

  if (stage === "uploading") {
    const done = queue.filter((item) => item.status === "done").length;
    const working = queue.some((item) => item.status === "queued" || item.status === "uploading");
    const checking = queue.some((item) => item.status === "scanning");
    const heading = zipProgress !== null ? "Creating ZIP…" : working ? "Uploading files…" : checking ? "Checking files…" : "Preparing the shared link…";
    return (
      <div className="flex flex-col gap-3">
        <p className="font-display text-2xl" role="status">{heading}</p>
        {zipProgress !== null ? (
          <progress className="w-full accent-[var(--accent)]" aria-label="ZIP compression" value={zipProgress} max={1} />
        ) : (
          <p className="text-sm text-[var(--ink-soft)]">{done} of {queue.length} ready. Keep this page open.</p>
        )}
        <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          {queue.map((item) => (
            <li key={item.id} className="rounded-md border border-[var(--line)] px-3 py-2 text-sm">
              <div className="flex min-w-0 items-center gap-2"><QueueStatusIcon item={item} /><span className="truncate">{item.file.name}</span></div>
              {item.status === "uploading" && (
                <progress aria-label={`Uploading ${item.file.name}`} className="mt-1 h-2 w-full accent-[var(--accent)]" max={1} value={item.progress} />
              )}
              {item.status === "scanning" && <p className="text-xs text-[var(--ink-soft)]">Checking format and scanning for malware…</p>}
              {item.status === "error" && <p className="text-xs text-[var(--danger)]">{item.error}</p>}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (stage === "ready") {
    const failed = queue.filter((item) => item.status === "error");
    const retryable = failed.filter((item) => !item.blocked);
    return (
      <div className="flex flex-col gap-4">
        <p className="font-display text-2xl" role="status">
          {pendingGroup ? "Shared link pending" : results.length > 1 ? "Transfers ready" : results.length === 1 ? "Transfer ready" : "Upload failed"}
        </p>
        {results.map((result) => <ResultRow key={result.publicToken} result={result} />)}
        {failed.length > 0 && (
          <div>
            <p className="text-sm text-[var(--danger)]">{failed.length} {failed.length === 1 ? "file" : "files"} failed to send.</p>
            <ul className="mt-1 space-y-1 break-words text-xs text-[var(--ink-soft)]">
              {failed.map((item) => <li key={item.id}>{item.file.name} — {item.error}</li>)}
            </ul>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
        {bannedUntil ? (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="text-sm text-[var(--danger)]">New uploads are temporarily blocked until {new Date(bannedUntil).toLocaleString()}.</p>
            {!pendingGroup && <button type="button" className="code-primary" onClick={retryAsAdmin}>Retry with admin code</button>}
          </div>
        ) : !pendingGroup && retryable.length > 0 && (
          <div className="flex flex-col items-start gap-1">
            <button type="button" onClick={() => startAgain(true)} className="code-primary">Retry failed files</button>
            {results.length > 0 && <p className="text-xs text-[var(--ink-soft)]">Retried files get new links. Existing links still work.</p>}
          </div>
        )}
        {pendingGroup ? (
          <button type="button" onClick={retryGroup} className="code-primary self-start">Finish transfer</button>
        ) : !bannedUntil && (
          <button type="button" onClick={() => startAgain(false)} className="self-start text-sm text-[var(--ink-soft)] underline">Send more files</button>
        )}
      </div>
    );
  }

  if (resumeScans) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm">Check {queue.length === 1 ? queue[0].file.name : `${queue.length} files`} again without uploading again.</p>
        {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
        <button type="button" className="code-primary" onClick={() => void send()}>Check again</button>
        <button type="button" className="text-xs text-[var(--ink-soft)] underline" onClick={() => startAgain(false)}>Send different files</button>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={SUPPORTED_FILE_ACCEPT}
        hidden
        onChange={(event) => {
          if (event.target.files?.length) void addFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <button
        type="button"
        disabled={checkingSelection}
        onClick={() => fileInputRef.current?.click()}
        onDragOver={(event) => { event.preventDefault(); setDragActive(true); }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          if (event.dataTransfer.files.length) void addFiles(event.dataTransfer.files);
        }}
        className={`rounded-xl border-2 border-dashed px-4 py-3 text-center transition-colors ${queue.length ? "" : "min-h-32"} ${dragActive ? "border-[var(--accent)] bg-[var(--accent)]/5" : "border-[var(--ink)]/25 hover:border-[var(--accent)]"}`}
      >
        <span className="block text-sm font-semibold">{checkingSelection ? "Checking file formats…" : queue.length ? "Add more files" : "Choose files"}</span>
        <span className="block text-xs text-[var(--ink-soft)]">Or drop files here · up to {MAX_FILES_PER_BATCH} files · {MAX_FILE_SIZE_BYTES / 1_000_000} MB each</span>
      </button>
      <p className="text-xs text-[var(--ink-soft)]">Files are checked for supported formats and malware before sharing.</p>

      {queue.length > 0 && (
        <ul className="flex max-h-48 flex-col gap-2 overflow-y-auto">
          {queue.map(({ id, file }) => (
            <li key={id} className="flex items-center gap-2 rounded-md border border-[var(--line)] px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{file.name}</span>
              <span className="shrink-0 font-data text-xs text-[var(--ink-soft)]">{formatBytes(file.size)}</span>
              <button type="button" onClick={() => setQueue(queue.filter((item) => item.id !== id))} aria-label={`Remove ${file.name}`} className="px-2 text-[var(--ink-soft)] hover:text-[var(--accent)]">×</button>
            </li>
          ))}
        </ul>
      )}

      {queue.length > 1 && (
        <label className="grid gap-1.5 text-sm">
          Share as
          <select value={mode} onChange={(event) => setMode(event.target.value as UploadMode)} className="w-full rounded-md border border-[var(--line)] bg-white px-3 py-2">
            <option value="group">One link · download files individually</option>
            <option value="zip">One link · download a ZIP (50 MB max)</option>
            <option value="separate">Separate link for each file</option>
          </select>
        </label>
      )}

      <div className="grid grid-cols-2 gap-3">
        <label className="grid min-w-0 gap-1.5 text-sm">
          Expires
          <select value={nearFull ? NEAR_FULL_EXPIRATION_MINUTES : expirationChoice} onChange={(event) => setExpirationChoice(event.target.value)} disabled={nearFull} className="min-w-0 rounded-md border border-[var(--line)] bg-white px-3 py-2">
            {ALLOWED_EXPIRATIONS_MINUTES.map((minutes) => <option key={minutes} value={minutes}>{EXPIRATION_LABELS[minutes]}</option>)}
            <option value={CUSTOM}>Custom…</option>
          </select>
        </label>

        <label className="grid min-w-0 gap-1.5 text-sm">
          Downloads per file
          <select value={downloadsChoice} onChange={(event) => setDownloadsChoice(event.target.value)} className="min-w-0 rounded-md border border-[var(--line)] bg-white px-3 py-2">
            <option value="">Unlimited</option>
            {ALLOWED_MAX_DOWNLOADS.map((limit) => <option key={limit} value={limit}>{limit}</option>)}
            <option value={CUSTOM}>Custom…</option>
          </select>
        </label>
      </div>

      {nearFull && <p className="text-xs text-[var(--ink-soft)]">Available storage is low. Transfers currently expire after 10 minutes.</p>}

      {!nearFull && expirationChoice === CUSTOM && (
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label className="grid min-w-0 gap-1.5">
            Duration
            <input type="number" min={0} step="any" value={customAmount} onChange={(event) => setCustomAmount(Number(event.target.value))} className="min-w-0 rounded-md border border-[var(--line)] bg-white px-3 py-2" />
          </label>
          <label className="grid min-w-0 gap-1.5">
            Unit
            <select value={customUnit} onChange={(event) => setCustomUnit(event.target.value as CustomUnit)} className="min-w-0 rounded-md border border-[var(--line)] bg-white px-3 py-2">
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </select>
          </label>
        </div>
      )}

      {downloadsChoice === CUSTOM && (
        <label className="grid gap-1.5 text-sm">
          Custom download limit
          <input type="number" min={MIN_DOWNLOADS_LIMIT} max={MAX_DOWNLOADS_LIMIT} value={customDownloads} onChange={(event) => setCustomDownloads(Number(event.target.value))} className="rounded-md border border-[var(--line)] bg-white px-3 py-2" />
        </label>
      )}

      {useAdmin ? (
        <div className="grid gap-2">
          <label htmlFor="upload-admin-code" className="text-sm font-medium">Authenticator code</label>
          <input id="upload-admin-code" ref={adminCodeRef} type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" value={adminCode}
            onChange={(event) => { setAdminCode(event.target.value); setAdminError(null); }}
            aria-invalid={adminError ? true : undefined} aria-describedby={adminError ? "upload-admin-hint upload-admin-error" : "upload-admin-hint"}
            className="rounded-md border border-[var(--line)] bg-white px-3 py-2 font-data" />
          <p id="upload-admin-hint" className="text-xs text-[var(--ink-soft)]">
            {needsAdmin ? `Transfers longer than ${MAX_EXPIRATION_MINUTES / 1440} days require an admin code. ` : ""}One code authorizes this upload.
          </p>
          {adminError && <p id="upload-admin-error" role="alert" className="text-sm text-[var(--danger)]">{adminError}</p>}
          {!needsAdmin && capacity?.status !== "full" && (
            <button type="button" onClick={() => { setShowAdminField(false); setAdminCode(""); setAdminError(null); }} className="justify-self-start text-xs text-[var(--ink-soft)] underline">Use standard upload</button>
          )}
        </div>
      ) : (
        <button type="button" onClick={() => setShowAdminField(true)} className="self-start text-xs text-[var(--ink-soft)] underline">Have an admin code?</button>
      )}

      {capacity?.status === "full" && <p className="text-sm text-[var(--danger)]">Storage is full. Add an admin code or try again when space frees up.</p>}
      {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
      <button
        type="submit"
        disabled={checkingSelection || queue.length === 0 || (capacity?.status === "full" && !useAdmin)}
        className="w-full rounded-md bg-[var(--accent)] py-3 font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
      >
        {useAdmin ? "Verify code and send" : queue.length > 1 ? `Send ${queue.length} files` : "Send file"}
      </button>
    </form>
  );
}
