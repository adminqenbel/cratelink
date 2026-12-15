import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { readObjectSize } from "@/lib/storage";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { EXPIRATION_START_BUFFER_SECONDS, PENDING_UPLOAD_TTL_MS } from "@/lib/constants";
import { UUID_PATTERN } from "@/lib/token";
import { scanStoredUpload, SCAN_REQUEST_TIMEOUT_MS } from "@/lib/malware-scanner";

function rejected(code: "malware" | "unsupported") {
  const error = code === "malware"
    ? "This file was blocked by the malware scanner."
    : "This file’s contents do not match a supported format, or it contains unsupported files.";
  return NextResponse.json({ error, code }, { status: 422 });
}

function scanning() {
  return NextResponse.json({ status: "scanning" }, { status: 202, headers: { "Retry-After": "3" } });
}

/**
 * Called by the client after it has finished PUTting the file bytes
 * directly to private object storage using the signed upload URL from
 * /api/upload/init. We independently verify the object actually landed in
 * storage before flipping the row to "active" — this prevents an
 * interrupted/failed upload from ever producing a shareable link that 404s
 * on download.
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
    .select("id, storage_path, original_filename, size_bytes, status, expiration_minutes, expires_at, created_at, scan_lease_until, scan_rejection")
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
  if (row.scan_rejection) return rejected(row.scan_rejection);
  if (row.scan_lease_until && Date.parse(row.scan_lease_until) > Date.now()) return scanning();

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

  const now = new Date();
  const lease = new Date(now.getTime() + SCAN_REQUEST_TIMEOUT_MS + 30_000).toISOString();
  const claim = await admin.from("files").update({ scan_lease_until: lease })
    .eq("id", row.id).eq("status", "pending").is("scan_rejection", null)
    .or(`scan_lease_until.is.null,scan_lease_until.lt.${now.toISOString()}`)
    .select("id").maybeSingle();
  if (claim.error) return NextResponse.json({ error: "Could not start the file scan. Try again." }, { status: 503 });
  if (!claim.data) return scanning();

  const updateClaim = (values: Record<string, string | number | null>) => admin.from("files").update(values)
    .eq("id", row.id).eq("status", "pending").eq("scan_lease_until", lease);

  let verdict;
  try {
    verdict = await scanStoredUpload(row);
  } catch {
    await updateClaim({ scan_lease_until: null });
    return NextResponse.json({ error: "File scanning is temporarily unavailable. Retry this file to check it again." }, { status: 503 });
  }

  if (verdict !== "clean") {
    const { data: blocked, error: blockError } = await updateClaim({
      scan_rejection: verdict, scan_lease_until: null, reserved_bytes: size,
    })
      .select("id").maybeSingle();
    if (blockError) return NextResponse.json({ error: "Could not finish the file scan. Try again." }, { status: 503 });
    return blocked ? rejected(verdict) : scanning();
  }

  const expiresAt = new Date(
    Date.now() + (row.expiration_minutes ?? 0) * 60 * 1000 + EXPIRATION_START_BUFFER_SECONDS * 1000
  ).toISOString();

  const { data: activated, error: updateError } = await updateClaim({
    status: "active", expires_at: expiresAt, scanned_at: new Date().toISOString(), scan_lease_until: null,
  })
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
  return scanning();
}
