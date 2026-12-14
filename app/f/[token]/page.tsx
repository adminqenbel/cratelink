import { notFound } from "next/navigation";
import { lookupActiveFiles } from "@/lib/queries";
import { limitShareExpiry, resolveShareAccess } from "@/lib/share-codes";
import { DownloadPanel } from "@/components/DownloadPanel";
import { CrateFileList } from "@/components/CrateFileList";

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

export default async function DownloadPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;

  const access = await resolveShareAccess(token);
  if (!access) notFound();
  const files = await lookupActiveFiles(access.tokenHash);
  if (files.length === 0) notFound();

  const isCrate = files.length > 1;
  const first = files[0];
  const expiresAt = limitShareExpiry(first.expires_at, access.expiresAt);
  const isPermanent = first.is_permanent && !access.expiresAt;

  return (
    <main className="page-frame surface px-5 sm:px-9 py-8">
      <header className="mb-6 border-b border-[var(--line)] pb-6">
        <span className="panel-icon send-icon mb-4" aria-hidden="true">↓</span>
        <h1 className="file-heading">{isCrate ? `${files.length} shared files` : first.original_filename}</h1>
        <p className="mt-2 text-sm text-[var(--ink-soft)]">
          {isCrate ? "Choose a file or download the full transfer." : formatBytes(first.size_bytes)}
        </p>
      </header>
      {isCrate ? (
        <CrateFileList
          token={token}
          files={files.map((file) => ({ id: file.id, filename: file.original_filename, sizeBytes: file.size_bytes }))}
          expiresAt={expiresAt}
          isPermanent={isPermanent}
        />
      ) : (
        <DownloadPanel token={token} fileId={first.id} expiresAt={expiresAt} isPermanent={isPermanent} />
      )}
    </main>
  );
}
