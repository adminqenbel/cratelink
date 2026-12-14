import "server-only";
import { NextResponse } from "next/server";
import { clientIpFrom } from "./ratelimit";
import { getSupabaseAdmin } from "./supabase-admin";

export async function readUploadRequest(req: Request): Promise<Record<string, unknown>> {
  if (req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json"
      || req.headers.get("Sec-Fetch-Site") === "cross-site") {
    throw new Error("Expected a same-site JSON request.");
  }
  const reader = req.body?.getReader();
  if (!reader) throw new Error("Missing request body.");
  const bytes = new Uint8Array(8192);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) {
        void reader.cancel().catch(() => {});
        throw new Error("Request body too large.");
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, offset)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected an object.");
    return parsed as Record<string, unknown>;
  } finally {
    reader.releaseLock();
  }
}

// Shared across instances and all three domains, including failed admin-code attempts.
export async function requestLimit(req: Request, scope: string, limit: number, windowSeconds: number) {
  const { data, error } = await getSupabaseAdmin().rpc("take_request_limit", {
    p_key: `${scope}:${clientIpFrom(req.headers)}`,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error || typeof data !== "number") {
    return NextResponse.json({ error: "Please try again shortly." }, { status: 503 });
  }
  if (data === 0) return null;
  return NextResponse.json({ error: "Too many requests. Please try again shortly." }, {
    status: 429, headers: { "Retry-After": String(data) },
  });
}
