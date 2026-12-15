import { NextResponse } from "next/server";
import { mintAdminUploadGrant, readAdminUploadPlan } from "@/lib/admin-upload";
import { checkBan, recordStrike } from "@/lib/abuse";
import { serverEnv } from "@/lib/env";
import { clientIpFrom } from "@/lib/ratelimit";
import { readUploadRequest, requestLimit } from "@/lib/request";
import { verifyTotp } from "@/lib/totp";
import { createUploadGroup } from "@/lib/upload-group";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid upload request." }, { status: 400 });
  }
  const plan = readAdminUploadPlan(body);
  const { adminCode, grouped } = body;
  if (!plan || typeof grouped !== "boolean" || (grouped && plan.count < 2)
      || typeof adminCode !== "string" || !/^\d{6}$/.test(adminCode)) {
    return NextResponse.json({ error: "Enter six digits and choose valid transfer settings." }, { status: 400 });
  }

  const secret = serverEnv.adminTotpSecret;
  if (!secret) return NextResponse.json({ error: "Admin access is unavailable right now." }, { status: 503 });
  const limited = await requestLimit(req, "admin-code", 60, 600);
  if (limited) return limited;

  if (!verifyTotp(secret, adminCode)) {
    const ip = clientIpFrom(req.headers);
    const existing = await checkBan(ip);
    const strike = existing.banned ? existing : await recordStrike(ip);
    return NextResponse.json({
      error: strike.banned
        ? "Uploads are temporarily blocked for this connection. A current admin code can still authorize this transfer."
        : "That code is incorrect or expired. Enter the current code from your authenticator.",
      bannedUntil: strike.bannedUntil,
    }, { status: 403 });
  }

  if (grouped) {
    const groupLimited = await requestLimit(req, "group-token", 20, 600);
    if (groupLimited) return groupLimited;
  }

  try {
    const group = grouped ? await createUploadGroup() : null;
    return NextResponse.json({ adminGrant: mintAdminUploadGrant(secret, req, plan, group?.groupToken ?? null), group });
  } catch {
    return NextResponse.json({ error: "Could not start this transfer. Try again." }, { status: 503 });
  }
}
