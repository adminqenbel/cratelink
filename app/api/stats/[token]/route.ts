import { NextRequest, NextResponse } from "next/server";
import { lookupActiveFiles } from "@/lib/queries";
import { UUID_PATTERN } from "@/lib/token";
import { isShareAccessToken, limitShareExpiry, resolveShareAccess } from "@/lib/share-codes";

/**
 * Public stats for a share link: download count, remaining downloads,
 * when it was created, when it expires. No new privilege here — anyone
 * who already has the token can see this same information (and more) on
 * the /f/[token] download page itself; this just exposes it as its own
 * small JSON endpoint so the UI can show/refresh it without a full page
 * reload. Uses the exact same validity predicate as the download page and
 * consume_download, so an expired/exhausted/unknown token gets the same
 * generic "not found" response here as everywhere else in the app —
 * stats don't outlive the link.
 *
 * `?file=<id>` scopes to one file within a crate (ARCHITECTURE.md §22);
 * without it, this only resolves when the token matches exactly one
 * active file, matching /api/download/[token]'s fallback behavior.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isShareAccessToken(token)) {
    return NextResponse.json({ error: "Link not found." }, { status: 404 });
  }

  const fileId = req.nextUrl.searchParams.get("file");
  if (fileId && !UUID_PATTERN.test(fileId)) {
    return NextResponse.json({ error: "Link not found." }, { status: 404 });
  }

  let files;
  let receiptExpiry: string | undefined;
  try {
    const access = await resolveShareAccess(token);
    if (!access) return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
    files = await lookupActiveFiles(access.tokenHash);
    receiptExpiry = access.expiresAt;
  } catch (err) {
    console.error("stats lookup failed", err);
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }

  const file = fileId ? files.find((f) => f.id === fileId) : files.length === 1 ? files[0] : undefined;

  if (!file) {
    return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
  }

  return NextResponse.json({
    downloadCount: file.download_count,
    maxDownloads: file.max_downloads,
    createdAt: file.created_at,
    expiresAt: limitShareExpiry(file.expires_at, receiptExpiry),
    isPermanent: file.is_permanent && !receiptExpiry,
  });
}
