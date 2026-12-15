import { NextRequest, NextResponse } from "next/server";
import { generatePublicToken, hashToken } from "@/lib/token";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mintCodeProof } from "@/lib/share-codes";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { checkBan, recordStrike } from "@/lib/abuse";
import { clientIpFrom } from "@/lib/ratelimit";
import { verifyTotp } from "@/lib/totp";
import { serverEnv } from "@/lib/env";
import { GROUP_TOKEN_RATE_LIMIT, GROUP_TOKEN_RATE_WINDOW_SECONDS } from "@/lib/constants";

/**
 * Mints a single share token for a "crate" — several files uploaded
 * together under one link/QR that the recipient browses and downloads
 * individually from (see app/f/[token]/page.tsx). A second, private key
 * authorizes adding files and finalizing the crate. Rate-limited the same as starting
 * an upload. A valid admin code bypasses the tighter anonymous checks.
 */
export async function POST(req: NextRequest) {
  const ip = clientIpFrom(req.headers);

  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { adminCode } = body;
  const limited = await requestLimit(req, "group-token", 20, 600);
  if (limited) return limited;

  let isAdmin = false;
  if (typeof adminCode === "string" && adminCode.trim().length > 0) {
    const secret = serverEnv.adminTotpSecret;
    if (!secret) return NextResponse.json({ error: "Admin access is not configured." }, { status: 503 });
    const adminLimited = await requestLimit(req, "admin-code", 60, 600);
    if (adminLimited) return adminLimited;
    isAdmin = verifyTotp(secret, adminCode);
    if (!isAdmin) {
      const strike = await recordStrike(ip);
      if (strike.banned) {
        return NextResponse.json(
          { error: "This IP has been temporarily banned for repeated abuse.", bannedUntil: strike.bannedUntil },
          { status: 403 }
        );
      }
      return NextResponse.json({ error: "Invalid admin code." }, { status: 403 });
    }
  }

  if (!isAdmin) {
    const ban = await checkBan(ip);
    if (ban.banned) {
      return NextResponse.json(
        { error: "This IP has been temporarily banned for repeated abuse.", bannedUntil: ban.bannedUntil },
        { status: 403 }
      );
    }

    const rate = await requestLimit(req, "group-token-anon", GROUP_TOKEN_RATE_LIMIT, GROUP_TOKEN_RATE_WINDOW_SECONDS);
    if (rate) {
      if (rate.status === 429) {
        const strike = await recordStrike(ip);
        if (strike.banned) {
          return NextResponse.json(
            { error: "This IP has been temporarily banned for repeated abuse.", bannedUntil: strike.bannedUntil },
            { status: 403 }
          );
        }
      }
      return rate;
    }
  }

  const publicToken = generatePublicToken();
  const uploadKey = generatePublicToken();
  const { error } = await getSupabaseAdmin().from("upload_groups").insert({
    token_hash: hashToken(publicToken),
    upload_hash: hashToken(uploadKey),
  });
  if (error) return NextResponse.json({ error: "Could not start this crate." }, { status: 503 });
  return NextResponse.json({
    groupToken: publicToken,
    groupUploadKey: uploadKey,
    codeProof: mintCodeProof(publicToken),
    shareUrl: `${serverEnv.siteUrl}/f/${publicToken}`,
  });
}
