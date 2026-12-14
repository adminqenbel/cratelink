import { NextRequest, NextResponse } from "next/server";
import { UUID_PATTERN } from "@/lib/token";
import { isShareAccessToken, resolveShareAccess } from "@/lib/share-codes";
import { consumeDownloadById, lookupActiveFiles } from "@/lib/queries";
import { signDownload } from "@/lib/storage";

// Next otherwise uses GET for HEAD, which would consume a download slot.
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}

/**
 * The only route that actually authorizes a download. It:
 *   1. Atomically validates the token (and, for a crate, which specific
 *      file within it) and consumes one download slot
 *      (consume_download_by_id — see the race-condition note in
 *      lib/queries.ts).
 *   2. Only after that succeeds, mints a short-lived signed URL for the
 *      real storage object and redirects the client to it.
 *
 * `?file=<id>` names which file to download when a token maps to more
 * than one (a crate — ARCHITECTURE.md §22); the /f/[token] page always
 * includes it when linking here. It's optional for backward
 * compatibility with the plain single-file case: if omitted, this falls
 * back to "the one active file this token matches" and 404s if that's
 * not exactly one row, rather than guessing.
 *
 * The signed URL is generated fresh per request and expires in
 * SIGNED_DOWNLOAD_URL_TTL_SECONDS — it is never stored or reused.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isShareAccessToken(token)) {
    return NextResponse.json({ error: "Link not found." }, { status: 404 });
  }
  if (/prefetch|prerender/i.test(`${req.headers.get("Sec-Purpose")} ${req.headers.get("Purpose")}`)) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }

  let fileId = req.nextUrl.searchParams.get("file");

  if (fileId && !UUID_PATTERN.test(fileId)) {
    return NextResponse.json({ error: "Link not found." }, { status: 404 });
  }

  let consumed;
  try {
    const access = await resolveShareAccess(token);
    if (!access) {
      return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
    }
    if (!fileId) {
      const matches = await lookupActiveFiles(access.tokenHash);
      if (matches.length !== 1) {
        return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
      }
      fileId = matches[0].id;
    }
    consumed = await consumeDownloadById(access.tokenHash, fileId, access.receiptHash);
  } catch (err) {
    console.error("download consume failed", err);
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }

  if (!consumed) {
    return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
  }

  try {
    const url = await signDownload(consumed.storage_path, consumed.original_filename);
    return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "private, no-store" } });
  } catch {
    console.error("download sign failed");
    return NextResponse.json({ error: "This link is no longer available." }, { status: 404 });
  }
}
