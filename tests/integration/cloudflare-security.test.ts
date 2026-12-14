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
  const codeShares: string[] = [];

  afterAll(async () => {
    const admin = getSupabaseAdmin();
    if (files.length) await admin.from("files").delete().in("id", files);
    if (groups.length) await admin.from("upload_groups").delete().in("token_hash", groups);
    if (keys.length) await admin.from("request_limits").delete().in("key", keys);
    if (codeShares.length) await admin.from("share_codes").delete().in("token_hash", codeShares);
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
    const { data: used, error } = await getSupabaseAdmin().rpc("total_storage_used");
    expect(error).toBeNull();
    const usedBytes = Number(used);
    // Keep the initial usage below the full threshold even on a populated test database.
    const reservation = Math.max(65_536, Math.ceil(usedBytes / 10));
    const quota = usedBytes + Math.floor(reservation * 1.5);
    const results = await Promise.all([
      reserve(hashToken(generatePublicToken()), null, 4, quota, reservation),
      reserve(hashToken(generatePublicToken()), null, 4, quota, reservation),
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
      expect((await anon.from("share_codes").select("*")).error).not.toBeNull();
    }
  });

  it("expires old codes, redeems a replacement once, and uses the original download limit", async () => {
    const admin = getSupabaseAdmin();
    const tokenHash = hashToken(generatePublicToken());
    codeShares.push(tokenHash);
    const { data: fileId, error } = await reserve(tokenHash, null);
    expect(error).toBeNull();
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    expect((await admin.from("files").update({ status: "active", expires_at: expiresAt }).eq("id", fileId)).error).toBeNull();
    const [firstCode, newCode, firstReceipt, secondReceipt] = Array.from({ length: 4 }, () => hashToken(generatePublicToken()));
    const ipKey = `fixture-${generatePublicToken()}`;
    keys.push(`code-redeem:${ipKey}`);
    const issue = (hash: string, length: number) => admin.rpc("issue_share_code", {
      p_token_hash: tokenHash, p_code_hash: hash, p_length: length,
    });
    const redeem = (hash: string, receipt: string) => admin.rpc("redeem_share_code", {
      p_code_hash: hash, p_receipt_hash: receipt, p_ip: ipKey, p_short: false,
    }).single<{ redeemed: boolean; retry_after: number }>();
    const first = await issue(firstCode, 4);
    expect(first.error).toBeNull();
    expect(Date.parse(first.data)).toBe(Date.parse(expiresAt));
    expect((await issue(newCode, 6)).error).toBeNull();
    expect((await redeem(firstCode, firstReceipt)).data).toEqual({ redeemed: false, retry_after: 0 });
    const results = await Promise.all([redeem(newCode, firstReceipt), redeem(newCode, secondReceipt)]);
    expect(results.every((result) => result.error === null)).toBe(true);
    expect(results.map((result) => result.data?.redeemed).sort()).toEqual([false, true]);
    const receipt = results[0].data?.redeemed ? firstReceipt : secondReceipt;
    const { data: access } = await admin.from("share_codes").select("token_hash").eq("receipt_hash", receipt).single();
    expect(access?.token_hash).toBe(tokenHash);
    expect((await consumeDownloadById(tokenHash, fileId, receipt))?.download_count).toBe(1);
    expect(await consumeDownloadById(tokenHash, fileId)).toBeNull();
  });

  it("caps long codes at 24 hours and refuses expired receipts without spending a download", async () => {
    const admin = getSupabaseAdmin();
    const tokenHash = hashToken(generatePublicToken());
    codeShares.push(tokenHash);
    const { data: fileId, error } = await reserve(tokenHash, null);
    expect(error).toBeNull();
    expect((await admin.from("files").update({ status: "active", is_permanent: true }).eq("id", fileId)).error).toBeNull();
    const code = hashToken(generatePublicToken());
    const receipt = hashToken(generatePublicToken());
    const issued = await admin.rpc("issue_share_code", { p_token_hash: tokenHash, p_code_hash: code, p_length: 6 });
    expect(issued.error).toBeNull();
    // The window is set by the database clock, not the local test host's clock.
    expect(Math.abs(Date.parse(issued.data) - Date.now() - 24 * 60 * 60_000)).toBeLessThan(10_000);
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    expect((await admin.from("share_codes").update({ receipt_hash: receipt, expires_at: oldTime }).eq("code_hash", code)).error)
      .toBeNull();
    expect(await consumeDownloadById(tokenHash, fileId, receipt)).toBeNull();
    expect((await consumeDownloadById(tokenHash, fileId))?.download_count).toBe(1);
  });

  it("limits repeated redemption guesses on the same connection", async () => {
    const admin = getSupabaseAdmin();
    const ipKey = `fixture-${generatePublicToken()}`;
    keys.push(`code-redeem:${ipKey}`);
    for (let attempt = 0; attempt < 9; attempt++) {
      const { data, error } = await admin.rpc("redeem_share_code", {
        p_code_hash: hashToken(generatePublicToken()), p_receipt_hash: hashToken(generatePublicToken()),
        p_ip: ipKey, p_short: false,
      }).single<{ redeemed: boolean; retry_after: number }>();
      expect(error).toBeNull();
      expect(data?.redeemed).toBe(false);
      if (attempt < 8) expect(data?.retry_after).toBe(0);
      else expect(data?.retry_after).toBeGreaterThan(0);
    }
  });
});
