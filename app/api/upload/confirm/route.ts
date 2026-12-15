import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { openObjectReader, readObjectSize } from "@/lib/storage";
import { FILE_FORMAT_SAMPLE_BYTES, matchesFileFormatSample } from "@/lib/file-preflight";
import { matchesArchiveDirectory } from "@/lib/archive-format";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { EXPIRATION_START_BUFFER_SECONDS, PENDING_UPLOAD_TTL_MS } from "@/lib/constants";
import { UUID_PATTERN } from "@/lib/token";

/**
 * Called by the client after it has finished PUTting the file bytes
 * directly to private object storage using the signed upload URL from
 * /api/upload/init. We independently verify the object actually landed in
 * storage and check its format before flipping the row to "active".
 *
 * expires_at is computed HERE, not at /api/upload/init, precisely because
 * this is the moment the file is actually usable — computing it at init
 * would start the clock before a single byte was uploaded, silently
 * eating into the expiration window of anything large/slow enough to take
 * a while to transfer. EXPIRATION_START_BUFFER_SECONDS adds a little more
 * room on top for the confirm round trip and QR render.
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { uploadId } = body;
  if (typeof uploadId !== "string" || !UUID_PATTERN.test(uploadId)) {
    return NextResponse.json({ error: "Invalid upload id." }, { status: 400 });
  }
  const limited = await requestLimit(req, "upload-confirm", 120, 600);
  if (limited) return limited;

  const admin = getSupabaseAdmin();
  const { data: row, error } = await admin
    .from("files")
    .select("id, storage_path, original_filename, size_bytes, status, expiration_minutes, expires_at, created_at")
    .eq("id", uploadId)
    .in("status", ["pending", "active"])
    .maybeSingle();

  if (error) {
    console.error("upload/confirm lookup failed", error);
    return NextResponse.json({ error: "Could not confirm upload." }, { status: 500 });
  }
  if (!row || (row.status === "pending" && Date.parse(row.created_at) <= Date.now() - PENDING_UPLOAD_TTL_MS)) {
    return NextResponse.json({ error: "Upload not found or no longer valid." }, { status: 404 });
  }
  if (row.status === "active") return NextResponse.json({ success: true, expiresAt: row.expires_at });

  let size: number | null;
  try {
    size = await readObjectSize(row.storage_path);
  } catch {
    return NextResponse.json({ error: "Could not check upload storage. Please retry." }, { status: 503 });
  }
  if (size !== Number(row.size_bytes)) {
    return NextResponse.json(
      { error: "Upload did not complete. Please try again." },
      { status: 409 }
    );
  }

  try {
    const read = await openObjectReader(row.storage_path);
    const sample = await read(0, Math.min(size, FILE_FORMAT_SAMPLE_BYTES));
    const matches = await matchesFileFormatSample(row.original_filename, size, sample)
      && await matchesArchiveDirectory(row.original_filename, size, (offset, length) =>
        offset + length <= sample.length ? Promise.resolve(sample.subarray(offset, offset + length)) : read(offset, length)
      );
    if (!matches) {
      return NextResponse.json({
        error: "The uploaded contents do not match a supported file format.",
        code: "unsupported_format",
      }, { status: 422 });
    }
  } catch {
    return NextResponse.json({ error: "Could not verify the uploaded file format. Please retry." }, { status: 503 });
  }

  const expiresAt = new Date(
    Date.now() + (row.expiration_minutes ?? 0) * 60 * 1000 + EXPIRATION_START_BUFFER_SECONDS * 1000
  ).toISOString();

  const { data: activated, error: updateError } = await admin
    .from("files")
    .update({ status: "active", expires_at: expiresAt })
    .eq("id", row.id)
    .eq("status", "pending")
    .select("expires_at")
    .maybeSingle();

  if (updateError) {
    console.error("upload/confirm update failed", updateError);
    return NextResponse.json({ error: "Could not confirm upload." }, { status: 500 });
  }

  if (activated) return NextResponse.json({ success: true, expiresAt: activated.expires_at });
  const { data: alreadyActive } = await admin.from("files").select("expires_at")
    .eq("id", uploadId).eq("status", "active").maybeSingle();
  if (alreadyActive) return NextResponse.json({ success: true, expiresAt: alreadyActive.expires_at });
  return NextResponse.json({ error: "Upload is no longer valid." }, { status: 409 });
}
