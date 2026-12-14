import { NextRequest, NextResponse } from "next/server";
import { hashToken } from "@/lib/token";
import { promoteToPermanent } from "@/lib/queries";
import { checkBan, recordStrike } from "@/lib/abuse";
import { verifyTotp } from "@/lib/totp";
import { clientIpFrom } from "@/lib/ratelimit";
import { serverEnv } from "@/lib/env";
import { readUploadRequest, requestLimit } from "@/lib/request";

/**
 * Promotes a temporary file to permanent. Admin-gated: requires a fresh,
 * valid admin TOTP code on every call, independent of whether the file
 * was originally uploaded with one — "keep permanently" is an admin
 * action full stop, not something the original uploader's choices alone
 * should unlock forever. Without this check, anyone with a share link
 * could have made any file permanent, which is a meaningfully different
 * (and unwanted) capability from just downloading it.
 *
 * Race safety (see ARCHITECTURE.md, Case B): promoteToPermanent's UPDATE
 * carries `is_permanent = false` and `expires_at > now()` in its WHERE
 * clause. Whichever of "this promote" or "a concurrent cleanup sweep
 * marking the row deleted" commits first wins; the other one's UPDATE
 * simply matches zero rows. There is no window where cleanup can delete a
 * file that has already been (or is concurrently being) promoted.
 *
 * The storage key is immutable. Postgres is the source of truth for permanence.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token || token.length > 200) {
    return NextResponse.json({ error: "Link not found." }, { status: 404 });
  }

  const ip = clientIpFrom(req.headers);
  const ban = await checkBan(ip);
  if (ban.banned) {
    return NextResponse.json(
      { error: "This IP has been temporarily banned for repeated abuse.", bannedUntil: ban.bannedUntil },
      { status: 403 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readUploadRequest(req);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const limited = await requestLimit(req, "admin-code", 60, 600);
  if (limited) return limited;
  const { adminCode } = body;

  const secret = serverEnv.adminTotpSecret;
  const isAdmin =
    typeof adminCode === "string" && adminCode.trim().length > 0 && !!secret && verifyTotp(secret, adminCode);

  if (!isAdmin) {
    const strike = await recordStrike(ip);
    if (strike.banned) {
      return NextResponse.json(
        { error: "This IP has been temporarily banned for repeated abuse.", bannedUntil: strike.bannedUntil },
        { status: 403 }
      );
    }
    return NextResponse.json({ error: "A valid admin code is required for this." }, { status: 403 });
  }

  const tokenHash = hashToken(token);

  let promoted: { id: string; storagePath: string }[];
  try {
    promoted = await promoteToPermanent(tokenHash);
  } catch (err) {
    console.error("keep-permanent update failed", err);
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }

  if (promoted.length === 0) {
    return NextResponse.json(
      { error: "This link is no longer available to modify." },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, count: promoted.length });
}
