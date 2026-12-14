import { afterAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { consumeDownloadById } from "@/lib/queries";
import { generatePublicToken, hashToken } from "@/lib/token";

const hasEnv = !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SERVICE_ROLE_KEY;

describe.skipIf(!hasEnv)("Crate Link production schema (live Supabase)", () => {
  const files: string[] = [];
  const groups: string[] = [];
  const keys: string[] = [];

  afterAll(async () => {
    const admin = getSupabaseAdmin();
    if (files.length) await admin.from("files").delete().in("id", files);
    if (groups.length) await admin.from("upload_groups").delete().in("token_hash", groups);
    if (keys.length) await admin.from("request_limits").delete().in("key", keys);
  });

  async function reserve(tokenHash: string, uploadHash: string | null, size = 4, quota = 900_000_000, reservedBytes?: number) {
    const result = await getSupabaseAdmin().rpc("reserve_upload", {
      p_file: {
        token_hash: tokenHash, storage_path: `temp/test/${generatePublicToken()}`,
        original_filename: "test.txt", mime_type: "text/plain", size_bytes: size,
        reserved_bytes: reservedBytes,
        expiration_minutes: 10, max_downloads: 1, is_admin_upload: false, uploader_ip: "192.0.2.1",
      },
      p_quota_bytes: quota, p_upload_hash: uploadHash,
    });
    if (result.data) files.push(result.data);
    return result;
  }

  it("requires the private upload key, finalizes once, and closes the crate to new files", async () => {
    const admin = getSupabaseAdmin();
    const tokenHash = hashToken(generatePublicToken());
    const uploadHash = hashToken(generatePublicToken());
    groups.push(tokenHash);
    expect((await admin.from("upload_groups").insert({ token_hash: tokenHash, upload_hash: uploadHash })).error).toBeNull();
    expect((await reserve(tokenHash, tokenHash)).error?.message).toBe("group_closed");
    const { data: id, error } = await reserve(tokenHash, uploadHash);
    expect(error).toBeNull();
    expect((await admin.from("files").update({ status: "active" }).eq("id", id)).error).toBeNull();

    const finalize = (key: string) => admin.rpc("finalize_upload_group", { p_token_hash: tokenHash, p_upload_hash: key });
    expect((await finalize(tokenHash)).data).toEqual([]);
    const first = await finalize(uploadHash);
    expect(first.error).toBeNull();
    expect(first.data).toHaveLength(1);
    expect(first.data[0].file_count).toBe(1);
    expect((await finalize(uploadHash)).data).toEqual(first.data);
    expect((await reserve(tokenHash, uploadHash)).error?.message).toBe("group_closed");

    const consumed = await consumeDownloadById(tokenHash, id);
    expect(consumed?.download_count).toBe(1);
    expect(await consumeDownloadById(tokenHash, id)).toBeNull();
    const check = await admin.rpc("claim_cleanup", { p_limit: 0 });
    expect(check.error).toBeNull();
    expect(check.data).toEqual([]);
  });

  it("serializes capacity checks and reservations", async () => {
    const { data: used } = await getSupabaseAdmin().rpc("total_storage_used");
    const quota = Number(used) + 13;
    const results = await Promise.all([
      reserve(hashToken(generatePublicToken()), null, 4, quota, 8),
      reserve(hashToken(generatePublicToken()), null, 4, quota, 8),
    ]);
    expect(results.filter(({ data }) => data)).toHaveLength(1);
    expect(results.find(({ error }) => error)?.error?.message).toBe("storage_full");
  });

  it("shares request limits and denies the anonymous API role access", async () => {
    const key = `test:${generatePublicToken()}`;
    keys.push(key);
    const parameters = { p_key: key, p_limit: 1, p_window_seconds: 60 };
    const first = await getSupabaseAdmin().rpc("take_request_limit", parameters);
    const second = await getSupabaseAdmin().rpc("take_request_limit", parameters);
    expect(first.data).toBe(0);
    expect(second.data).toBeGreaterThan(0);

    const anonKey = process.env.CRATE_TEST_ANON_KEY;
    if (anonKey) {
      const anon = createClient(process.env.SUPABASE_URL!, anonKey);
      expect((await anon.rpc("take_request_limit", parameters)).error).not.toBeNull();
      expect((await anon.from("upload_groups").select("*")).error).not.toBeNull();
    }
  });
});
