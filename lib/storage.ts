import "server-only";
import { AwsClient } from "aws4fetch";
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS, STORAGE_BUCKET } from "./constants";
import { serverEnv } from "./env";
import { getSupabaseAdmin } from "./supabase-admin";
import type { UploadTarget } from "./types";

export function isR2Path(path: string): boolean {
  return path.startsWith("r2/");
}

function r2Object(path: string) {
  const bucket = serverEnv.r2BucketName;
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error("Invalid R2 bucket name.");
  }
  const { accountId, accessKeyId, secretAccessKey } = serverEnv.r2Credentials;
  const url = new URL(`https://${accountId}.r2.cloudflarestorage.com`);
  url.pathname = `/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const client = new AwsClient({ accessKeyId, secretAccessKey, region: "auto", service: "s3", retries: 0 });
  return { client, url };
}

function supabaseBucket() {
  return getSupabaseAdmin().storage.from(STORAGE_BUCKET);
}

export async function signUpload(path: string, size: number, filename: string): Promise<UploadTarget> {
  if (!isR2Path(path)) {
    const { data, error } = await supabaseBucket().createSignedUploadUrl(path);
    if (error) throw error;
    return { url: data.signedUrl, backend: "supabase", anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
  }

  const { client, url } = r2Object(path);
  url.searchParams.set("X-Amz-Expires", "1800");
  const encoded = encodeURIComponent(filename.toWellFormed()).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="file"; filename*=UTF-8''${encoded}`,
    "Cache-Control": "private, no-store",
    "If-None-Match": "*",
  };
  // The browser sets Content-Length for the raw File body. Signing it bounds the reserved upload size.
  const signed = await client.sign(url, {
    method: "PUT",
    headers: { ...headers, "Content-Length": String(size) },
    aws: { signQuery: true, allHeaders: true },
  });
  return { url: signed.url, backend: "r2", headers };
}

export async function readObjectSize(path: string): Promise<number | null> {
  if (isR2Path(path)) {
    const { client, url } = r2Object(path);
    const response = await client.fetch(url, { method: "HEAD" });
    if (response.status === 404) return null;
    const length = response.headers.get("Content-Length");
    if (!response.ok || length === null || !/^\d+$/.test(length)) {
      throw new Error(`R2 object size could not be checked (${response.status}).`);
    }
    return Number(length);
  }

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
  if (isR2Path(path)) {
    const { client, url } = r2Object(path);
    url.searchParams.set("X-Amz-Expires", String(SIGNED_DOWNLOAD_URL_TTL_SECONDS));
    return (await client.sign(url, { method: "GET", aws: { signQuery: true } })).url;
  }
  const { data, error } = await supabaseBucket().createSignedUrl(path, SIGNED_DOWNLOAD_URL_TTL_SECONDS, { download: filename });
  if (error) throw error;
  return data.signedUrl;
}

export async function removeObject(path: string): Promise<void> {
  if (isR2Path(path)) {
    const { client, url } = r2Object(path);
    const response = await client.fetch(url, { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw new Error(`R2 delete failed (${response.status}).`);
    return;
  }
  const { error } = await supabaseBucket().remove([path]);
  if (error) throw error;
}
