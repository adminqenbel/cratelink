import { NextResponse } from "next/server";
import { serverEnv } from "@/lib/env";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { codeHash, hasCodeProof, randomShareCode } from "@/lib/share-codes";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { hashToken, PUBLIC_TOKEN_PATTERN } from "@/lib/token";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const { publicToken, codeProof, length } = body;
  if (typeof publicToken !== "string" || !PUBLIC_TOKEN_PATTERN.test(publicToken)
      || typeof codeProof !== "string" || (length !== 4 && length !== 6)) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  if (!serverEnv.shareCodeSecret) {
    return NextResponse.json({ error: "Share codes are temporarily unavailable." }, { status: 503 });
  }
  if (!hasCodeProof(publicToken, codeProof)) {
    return NextResponse.json({ error: "This transfer is unavailable." }, { status: 404 });
  }
  const limited = await requestLimit(req, "code-issue", 20, 600);
  if (limited) return limited;

  const admin = getSupabaseAdmin();
  const tokenHash = hashToken(publicToken);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomShareCode(length);
    const { data, error } = await admin.rpc("issue_share_code", {
      p_token_hash: tokenHash,
      p_code_hash: codeHash(code),
      p_length: length,
    });
    if (error?.code === "23505") continue;
    if (error) {
      console.error("Share code creation failed", error.code);
      break;
    }
    if (!data) return NextResponse.json({ error: "This transfer is unavailable." }, { status: 404 });
    return NextResponse.json({ code, expiresAt: data });
  }

  return NextResponse.json({ error: "Could not generate a code. Please try again." }, { status: 503 });
}
