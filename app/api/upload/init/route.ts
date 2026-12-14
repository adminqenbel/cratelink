import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { datePathPrefix, generatePublicToken, generateStorageKey, hashToken, PUBLIC_TOKEN_PATTERN } from "@/lib/token";
import { sanitizeFilename, sanitizeMimeType } from "@/lib/sanitize";
import { clientIpFrom } from "@/lib/ratelimit";
import { checkBan, recordStrike } from "@/lib/abuse";
import { verifyTotp } from "@/lib/totp";
import { getCapacity } from "@/lib/capacity";
import { serverEnv } from "@/lib/env";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { signUpload } from "@/lib/storage";
import {
  ADMIN_UPLOAD_SAFETY_MARGIN_BYTES,
  MAX_DOWNLOADS_LIMIT,
  MAX_EXPIRATION_MINUTES,
  MAX_EXPIRATION_MINUTES_ADMIN,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_BYTES_ADMIN,
  MIN_DOWNLOADS_LIMIT,
  MIN_EXPIRATION_MINUTES,
  NEAR_FULL_EXPIRATION_MINUTES,
  UPLOAD_INIT_RATE_LIMIT,
  UPLOAD_INIT_RATE_WINDOW_SECONDS,
} from "@/lib/constants";

const ABUSE_WARNING = " Repeated attempts to bypass this limit will result in a temporary ban.";
const NEAR_FULL_MESSAGE =
  "We're low on storage space right now, so only the 10-minute expiration is available until " +
  "some room frees up. Please try a longer duration again in a little while.";

function bannedResponse(bannedUntil: string | null) {
  return NextResponse.json(
    {
      error: "This IP has been temporarily banned for repeated abuse.",
      bannedUntil,
    },
    { status: 403 }
  );
}

export async function POST(req: NextRequest) {
  const ip = clientIpFrom(req.headers);

  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { filename, mimeType, sizeBytes, expiresMinutes, maxDownloads, adminCode, groupToken, groupUploadKey } = body;
  const limited = await requestLimit(req, "upload-init", 120, 600);
  if (limited) return limited;

  // A valid admin code is checked FIRST, before the ban/rate-limit checks
  // below, precisely so that a correct code can skip them — the operator's
  // own legitimate use of their own tool should never be blocked by
  // guardrails meant for anonymous traffic (Terms of Service §10). A wrong
  // code still costs a strike, same as before; brute-forcing a 6-digit
  // rotating code is exactly what this system exists to deter.
  let isAdmin = false;
  if (typeof adminCode === "string" && adminCode.trim().length > 0) {
    const adminLimited = await requestLimit(req, "admin-code", 60, 600);
    if (adminLimited) return adminLimited;
    const secret = serverEnv.adminTotpSecret;
    isAdmin = !!secret && verifyTotp(secret, adminCode);
    if (!isAdmin) {
      const strike = await recordStrike(ip);
      if (strike.banned) return bannedResponse(strike.bannedUntil);
      return NextResponse.json({ error: "Invalid admin code." }, { status: 403 });
    }
  }

  if (!isAdmin) {
    const ban = await checkBan(ip);
    if (ban.banned) {
      return bannedResponse(ban.bannedUntil);
    }

    const rate = await requestLimit(req, "upload-init-anon", UPLOAD_INIT_RATE_LIMIT, UPLOAD_INIT_RATE_WINDOW_SECONDS);
    if (rate) {
      if (rate.status === 429) {
        const strike = await recordStrike(ip);
        if (strike.banned) return bannedResponse(strike.bannedUntil);
      }
      return rate;
    }
  }

  const capacity = await getCapacity();
  // Admin bypasses the hard "full" block too — the maxFileSize calculation
  // just below still keeps a real safety margin, so this can never actually
  // push storage past its limit; it just stops treating "full" as an
  // outright refusal for the one code path that's allowed to push closer
  // to the edge.
  if (capacity.status === "full" && !isAdmin) {
    return NextResponse.json(
      {
        error:
          "Crate Link is out of storage space right now. Files expire and get cleaned up over " +
          "time, freeing up room — please wait a while and try again.",
        capacity: capacity.status,
      },
      { status: 503 }
    );
  }

  let publicToken: string;
  let groupUploadHash: string | null = null;
  if (groupToken !== undefined || groupUploadKey !== undefined) {
    if (typeof groupToken !== "string" || !PUBLIC_TOKEN_PATTERN.test(groupToken)
        || typeof groupUploadKey !== "string" || !PUBLIC_TOKEN_PATTERN.test(groupUploadKey)) {
      return NextResponse.json({ error: "Invalid crate upload credentials." }, { status: 400 });
    }
    publicToken = groupToken;
    groupUploadHash = hashToken(groupUploadKey);
  } else {
    publicToken = generatePublicToken();
  }

  // Even an admin code can't outrun actual available space — it raises
  // the ceiling up to what's really left, minus a safety margin, never
  // past it.
  const remainingBytes = Math.max(0, capacity.quotaBytes - capacity.usedBytes);
  const maxFileSize = isAdmin
    ? Math.max(0, Math.min(MAX_FILE_SIZE_BYTES_ADMIN, remainingBytes - ADMIN_UPLOAD_SAFETY_MARGIN_BYTES))
    : MAX_FILE_SIZE_BYTES;
  const maxExpiration = isAdmin ? MAX_EXPIRATION_MINUTES_ADMIN : MAX_EXPIRATION_MINUTES;

  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    return NextResponse.json({ error: "Invalid file size." }, { status: 400 });
  }
  if (sizeBytes > maxFileSize) {
    if (!isAdmin) {
      const strike = await recordStrike(ip);
      if (strike.banned) return bannedResponse(strike.bannedUntil);
    }
    return NextResponse.json(
      {
        error: isAdmin
          ? `Not enough storage space left for a file this size (${Math.floor(maxFileSize / (1024 * 1024))} MB available).`
          : `File exceeds the ${Math.floor(maxFileSize / (1024 * 1024))} MB limit.${ABUSE_WARNING}`,
      },
      { status: 413 }
    );
  }

  // Near-full: standard uploads are held to the shortest expiration so
  // whatever's stored turns over faster. This is enforced here, not just
  // hidden in the UI, since the UI's restriction alone is only advisory.
  if (!isAdmin && capacity.status === "near_full" && expiresMinutes !== NEAR_FULL_EXPIRATION_MINUTES) {
    return NextResponse.json({ error: NEAR_FULL_MESSAGE, capacity: capacity.status }, { status: 409 });
  }

  if (
    typeof expiresMinutes !== "number" ||
    !Number.isFinite(expiresMinutes) ||
    !Number.isInteger(expiresMinutes) ||
    expiresMinutes < MIN_EXPIRATION_MINUTES ||
    expiresMinutes > maxExpiration
  ) {
    if (!isAdmin && typeof expiresMinutes === "number" && expiresMinutes > MAX_EXPIRATION_MINUTES) {
      const strike = await recordStrike(ip);
      if (strike.banned) return bannedResponse(strike.bannedUntil);
    }
    return NextResponse.json(
      {
        error:
          `Expiration must be between ${MIN_EXPIRATION_MINUTES} minute and ${Math.floor(
            maxExpiration / (24 * 60)
          )} days.` + (isAdmin ? "" : ABUSE_WARNING),
      },
      { status: 400 }
    );
  }

  let normalizedMaxDownloads: number | null = null;
  if (maxDownloads !== null && maxDownloads !== undefined) {
    if (
      typeof maxDownloads !== "number" ||
      !Number.isFinite(maxDownloads) ||
      !Number.isInteger(maxDownloads) ||
      maxDownloads < MIN_DOWNLOADS_LIMIT ||
      maxDownloads > MAX_DOWNLOADS_LIMIT
    ) {
      return NextResponse.json(
        {
          error: `Download limit must be between ${MIN_DOWNLOADS_LIMIT} and ${MAX_DOWNLOADS_LIMIT}.`,
        },
        { status: 400 }
      );
    }
    normalizedMaxDownloads = maxDownloads;
  }

  const safeFilename = sanitizeFilename(typeof filename === "string" ? filename : "");
  const safeMimeType = sanitizeMimeType(typeof mimeType === "string" ? mimeType : "");

  const storageKey = generateStorageKey();
  const storagePath = `${serverEnv.r2BucketName ? "r2" : "temp"}/${datePathPrefix()}/${storageKey}`;

  const admin = getSupabaseAdmin();

  // expires_at is deliberately NOT set here — the clock shouldn't start
  // until the file has actually finished uploading (see
  // app/api/upload/confirm/route.ts). expiresMinutes is already fully
  // validated above, so it's safe to persist and trust again at confirm
  // time without re-validating.
  const { data: uploadId, error: insertError } = await admin.rpc("reserve_upload", {
    p_file: {
      token_hash: hashToken(publicToken),
      storage_path: storagePath,
      original_filename: safeFilename,
      mime_type: safeMimeType,
      size_bytes: sizeBytes,
      expiration_minutes: expiresMinutes,
      max_downloads: normalizedMaxDownloads,
      is_admin_upload: isAdmin,
      uploader_ip: ip,
    },
    p_quota_bytes: Math.floor(capacity.quotaBytes),
    p_upload_hash: groupUploadHash,
  });

  if (insertError || !uploadId) {
    if (insertError?.message === "group_closed") {
      return NextResponse.json({ error: "This crate cannot accept more files." }, { status: 409 });
    }
    if (insertError?.message === "storage_near_full") {
      return NextResponse.json({ error: NEAR_FULL_MESSAGE, capacity: "near_full" }, { status: 409 });
    }
    if (insertError?.message === "storage_full") {
      return NextResponse.json({ error: "There is not enough storage available for this file." }, { status: 503 });
    }
    console.error("upload/init reservation failed", insertError?.code);
    return NextResponse.json({ error: "Could not start upload." }, { status: 500 });
  }

  let upload;
  try {
    upload = await signUpload(storagePath, sizeBytes, safeFilename);
  } catch {
    console.error("upload/init sign failed");
    await admin.from("files").delete().eq("id", uploadId);
    return NextResponse.json({ error: "Could not start upload." }, { status: 500 });
  }

  return NextResponse.json({
    uploadId,
    upload,
    publicToken,
    shareUrl: `${serverEnv.siteUrl}/f/${publicToken}`,
    isAdmin,
  });
}
