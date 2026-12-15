import "server-only";
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS, STORAGE_BUCKET } from "./constants";
import { getSupabaseAdmin } from "./supabase-admin";
import type { UploadTarget } from "./types";

function supabaseBucket() {
  return getSupabaseAdmin().storage.from(STORAGE_BUCKET);
}

export async function signUpload(path: string): Promise<UploadTarget> {
  const { data, error } = await supabaseBucket().createSignedUploadUrl(path, { upsert: false });
  if (error) throw error;
  return { url: data.signedUrl, backend: "supabase" };
}

export async function readObjectSize(path: string): Promise<number | null> {
  const lastSlash = path.lastIndexOf("/");
  const folder = path.slice(0, lastSlash);
  const name = path.slice(lastSlash + 1);
  for (const delay of [0, 300, 700]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const { data, error } = await supabaseBucket().list(folder, { limit: 1, search: name });
    if (error) throw error;
    const size = data?.find((entry) => entry.name === name)?.metadata?.size;
    if (typeof size === "number") return size;
  }
  return null;
}

export async function signDownload(path: string, filename: string): Promise<string> {
  const { data, error } = await supabaseBucket().createSignedUrl(path, SIGNED_DOWNLOAD_URL_TTL_SECONDS, { download: filename });
  if (error) throw error;
  return data.signedUrl;
}

export async function signScanRead(path: string): Promise<string> {
  const { data, error } = await supabaseBucket().createSignedUrl(path, 180);
  if (error) throw error;
  return data.signedUrl;
}

export async function removeObject(path: string): Promise<void> {
  const { error } = await supabaseBucket().remove([path]);
  if (error) throw error;
}
