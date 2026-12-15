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

export async function openObjectReader(path: string) {
  const { data, error } = await supabaseBucket().createSignedUrl(path, SIGNED_DOWNLOAD_URL_TTL_SECONDS);
  if (error) throw error;
  return (offset: number, length: number) => readObjectRange(data.signedUrl, offset, length);
}

async function readObjectRange(url: string, offset: number, length: number): Promise<Uint8Array> {
  const range = `${offset}-${offset + length - 1}`;
  const response = await fetch(url, {
    headers: { Range: `bytes=${range}` },
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
  if ((response.status !== 206 && (response.status !== 200 || offset !== 0)) || !response.body) {
    await response.body?.cancel();
    throw new Error("Could not read uploaded object.");
  }
  if (response.status === 206 && !response.headers.get("Content-Range")?.startsWith(`bytes ${range}/`)) {
    await response.body.cancel();
    throw new Error("Unexpected upload byte range.");
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  let copied = 0;
  try {
    while (copied < length) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Incomplete upload byte range.");
      const chunk = value.subarray(0, length - copied);
      bytes.set(chunk, copied);
      copied += chunk.length;
    }
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function signDownload(path: string, filename: string): Promise<string> {
  const { data, error } = await supabaseBucket().createSignedUrl(path, SIGNED_DOWNLOAD_URL_TTL_SECONDS, { download: filename });
  if (error) throw error;
  return data.signedUrl;
}

export async function removeObject(path: string): Promise<void> {
  const { error } = await supabaseBucket().remove([path]);
  if (error) throw error;
}
