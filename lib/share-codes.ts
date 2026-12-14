import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { serverEnv } from "./env";
import { SHARE_CODE_ALPHABET, type ShareCodeLength } from "./share-code-format";
import { getSupabaseAdmin } from "./supabase-admin";
import { generatePublicToken, hashToken, PUBLIC_TOKEN_PATTERN } from "./token";

const RECEIPT_PREFIX = "r_";

function keyedHash(secret: string, purpose: string, value: string): Buffer {
  return createHmac("sha256", secret).update(`${purpose}\0${value}`).digest();
}

export function mintCodeProof(publicToken: string): string | undefined {
  const secret = serverEnv.shareCodeSecret;
  return secret ? keyedHash(secret, "cratelink-code-issuer-v1", publicToken).toString("base64url") : undefined;
}

export function hasCodeProof(publicToken: string, proof: string): boolean {
  const expected = mintCodeProof(publicToken);
  return !!expected && PUBLIC_TOKEN_PATTERN.test(proof)
    && timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}

export function codeHash(code: string): string {
  const secret = serverEnv.shareCodeSecret;
  if (!secret) throw new Error("Share codes are not configured.");
  return keyedHash(secret, "cratelink-code-lookup-v1", code).toString("hex");
}

export function randomShareCode(length: ShareCodeLength): string {
  return Array.from(randomBytes(length), (byte) => SHARE_CODE_ALPHABET[byte & 31]).join("");
}

export function generateShareReceipt(): string {
  return `${RECEIPT_PREFIX}${generatePublicToken()}`;
}

export function isShareAccessToken(token: string): boolean {
  return PUBLIC_TOKEN_PATTERN.test(token)
    || (token.startsWith(RECEIPT_PREFIX) && PUBLIC_TOKEN_PATTERN.test(token.slice(RECEIPT_PREFIX.length)));
}

export async function resolveShareAccess(token: string): Promise<{
  tokenHash: string;
  receiptHash?: string;
  expiresAt?: string;
} | null> {
  if (PUBLIC_TOKEN_PATTERN.test(token)) return { tokenHash: hashToken(token) };
  if (!isShareAccessToken(token)) return null;

  const receiptHash = hashToken(token);
  const { data, error } = await getSupabaseAdmin().from("share_codes")
    .select("token_hash, expires_at").eq("receipt_hash", receiptHash)
    .gt("expires_at", new Date().toISOString()).maybeSingle();
  if (error) throw error;
  return data ? { tokenHash: data.token_hash, receiptHash, expiresAt: data.expires_at } : null;
}

export function limitShareExpiry(expiresAt: string | null, receiptExpiresAt?: string): string | null {
  if (!receiptExpiresAt) return expiresAt;
  return expiresAt && Date.parse(expiresAt) < Date.parse(receiptExpiresAt) ? expiresAt : receiptExpiresAt;
}
