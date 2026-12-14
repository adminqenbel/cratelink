import { NextResponse } from "next/server";
import { serverEnv } from "@/lib/env";
import { clientIpFrom } from "@/lib/ratelimit";
import { readUploadRequest } from "@/lib/request";
import { isShareCode, normalizeShareCode } from "@/lib/share-code-format";
import { codeHash, generateShareReceipt } from "@/lib/share-codes";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { hashToken } from "@/lib/token";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const code = typeof body.code === "string" ? normalizeShareCode(body.code) : "";
  if (!isShareCode(code)) return NextResponse.json({ error: "Enter a 4- or 6-character code." }, { status: 400 });
  if (!serverEnv.shareCodeSecret) {
    return NextResponse.json({ error: "Share codes are temporarily unavailable." }, { status: 503 });
  }

  const receipt = generateShareReceipt();
  const { data, error } = await getSupabaseAdmin().rpc("redeem_share_code", {
    p_code_hash: codeHash(code),
    p_receipt_hash: hashToken(receipt),
    p_ip: clientIpFrom(req.headers),
    p_short: code.length === 4,
  }).single<{ redeemed: boolean; retry_after: number }>();

  if (error || !data) {
    console.error("Share code redemption failed", error?.code);
    return NextResponse.json({ error: "Could not open the transfer. Please try again." }, { status: 503 });
  }
  if (data.retry_after > 0) {
    return NextResponse.json({ error: "Too many attempts. Wait a few minutes, then try again." }, {
      status: 429, headers: { "Retry-After": String(data.retry_after) },
    });
  }
  if (!data.redeemed) {
    return NextResponse.json({ error: "This code is incorrect, expired, or already used." }, { status: 404 });
  }
  return NextResponse.json({ path: `/f/${receipt}` });
}
