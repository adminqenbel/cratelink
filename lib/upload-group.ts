import "server-only";
import { serverEnv } from "./env";
import { mintCodeProof } from "./share-codes";
import { getSupabaseAdmin } from "./supabase-admin";
import { generatePublicToken, hashToken } from "./token";

export async function createUploadGroup() {
  const groupToken = generatePublicToken();
  const groupUploadKey = generatePublicToken();
  const { error } = await getSupabaseAdmin().from("upload_groups").insert({
    token_hash: hashToken(groupToken),
    upload_hash: hashToken(groupUploadKey),
  });
  if (error) throw new Error("Could not start this transfer.");
  return {
    groupToken,
    groupUploadKey,
    codeProof: mintCodeProof(groupToken),
    shareUrl: `${serverEnv.siteUrl}/f/${groupToken}`,
  };
}
