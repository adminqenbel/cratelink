import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  MAX_DOWNLOADS_LIMIT, MAX_EXPIRATION_MINUTES_ADMIN, MAX_FILES_PER_BATCH,
  MIN_DOWNLOADS_LIMIT, MIN_EXPIRATION_MINUTES,
} from "./constants";
import { serverEnv } from "./env";
import { clientIpFrom } from "./ratelimit";
import { datePathPrefix, generatePublicToken, PUBLIC_TOKEN_PATTERN } from "./token";

const GRANT_TTL_MS = 45 * 60 * 1000;

interface UploadPlan {
  count: number;
  expiresMinutes: number;
  maxDownloads: number | null;
}

interface AdminUploadGrant extends UploadPlan {
  groupToken: string | null;
  nonce: string;
  expiresAt: number;
}

function integerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

export function readAdminUploadPlan({ count, expiresMinutes, maxDownloads }: Record<string, unknown>): UploadPlan | null {
  if (!integerInRange(count, 1, MAX_FILES_PER_BATCH)
      || !integerInRange(expiresMinutes, MIN_EXPIRATION_MINUTES, MAX_EXPIRATION_MINUTES_ADMIN)
      || (maxDownloads !== null && !integerInRange(maxDownloads, MIN_DOWNLOADS_LIMIT, MAX_DOWNLOADS_LIMIT))) {
    return null;
  }
  return { count, expiresMinutes, maxDownloads };
}

function sign(secret: string, req: Request, payload: string): Buffer {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["file-link-admin-upload-v1", new URL(req.url).origin, clientIpFrom(req.headers), payload]))
    .digest();
}

export function mintAdminUploadGrant(secret: string, req: Request, plan: UploadPlan, groupToken: string | null): string {
  const grant: AdminUploadGrant = { ...plan, groupToken, nonce: generatePublicToken(), expiresAt: Date.now() + GRANT_TTL_MS };
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return `${payload}.${sign(secret, req, payload).toString("base64url")}`;
}

export function adminUploadPath(req: Request, body: Record<string, unknown>): string | null {
  const { adminGrant, slot, expiresMinutes, maxDownloads, groupToken } = body;
  const secret = serverEnv.adminTotpSecret;
  if (!secret || typeof adminGrant !== "string" || adminGrant.length > 512) return null;
  const [payload, signature, extra] = adminGrant.split(".");
  if (extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(payload) || !signature || !PUBLIC_TOKEN_PATTERN.test(signature)) return null;
  const signatureBytes = Buffer.from(signature, "base64url");
  if (!timingSafeEqual(sign(secret, req, payload), signatureBytes)) return null;

  // Only parse data signed by the server. A slot maps to the same unique
  // storage_path for the entire grant, even across concurrent requests.
  const grant: AdminUploadGrant = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (Date.now() >= grant.expiresAt || !integerInRange(slot, 0, grant.count - 1)
      || grant.expiresMinutes !== expiresMinutes || grant.maxDownloads !== (maxDownloads ?? null)
      || grant.groupToken !== (groupToken ?? null)) return null;
  const issued = new Date(grant.expiresAt - GRANT_TTL_MS);
  const key = createHmac("sha256", secret).update(`file-link-admin-upload-slot-v1:${grant.nonce}:${slot}`).digest("base64url");
  return `temp/${datePathPrefix(issued)}/${key}`;
}
