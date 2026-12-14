import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { hashToken, PUBLIC_TOKEN_PATTERN } from "@/lib/token";
import { readUploadRequest, requestLimit } from "@/lib/request";

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { groupToken, groupUploadKey } = body;
  if (typeof groupToken !== "string" || !PUBLIC_TOKEN_PATTERN.test(groupToken)
      || typeof groupUploadKey !== "string" || !PUBLIC_TOKEN_PATTERN.test(groupUploadKey)) {
    return NextResponse.json({ error: "Invalid crate upload credentials." }, { status: 400 });
  }
  const limited = await requestLimit(req, "group-finalize", 30, 600);
  if (limited) return limited;

  const { data, error } = await getSupabaseAdmin().rpc("finalize_upload_group", {
    p_token_hash: hashToken(groupToken),
    p_upload_hash: hashToken(groupUploadKey),
  }).maybeSingle<{ expires_at: string; file_count: number }>();

  if (error) return NextResponse.json({ error: "Could not finalize crate." }, { status: 500 });
  if (!data) return NextResponse.json({ error: "This crate is no longer available." }, { status: 404 });
  return NextResponse.json({ success: true, expiresAt: data.expires_at, count: data.file_count });
}
