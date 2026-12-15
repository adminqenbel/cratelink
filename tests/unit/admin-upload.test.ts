import { afterEach, describe, expect, it, vi } from "vitest";
import { adminUploadPath, mintAdminUploadGrant, readAdminUploadPlan } from "@/lib/admin-upload";

const secret = "a test signing key";
const plan = { count: 2, expiresMinutes: 31 * 24 * 60, maxDownloads: 5 };

function request(host = "filelink.qenbel.site", ip = "192.0.2.1") {
  return new Request(`https://${host}/api/upload/init`, { headers: { "cf-connecting-ip": ip } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("admin upload authorizations", () => {
  it("authorizes every slot after the original code would have rotated", () => {
    vi.stubEnv("ADMIN_TOTP_SECRET", secret);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T23:59:50Z"));
    const req = request();
    const adminGrant = mintAdminUploadGrant(secret, req, plan, "group-token");
    const body = { ...plan, adminGrant, slot: 0, groupToken: "group-token" };
    const firstPath = adminUploadPath(req, body);
    expect(firstPath).toMatch(/^temp\/2026\/12\/15\/23\//);

    vi.advanceTimersByTime(5 * 60_000);
    expect(adminUploadPath(req, body)).toBe(firstPath);
    expect(adminUploadPath(req, { ...body, slot: 1 })).toMatch(/^temp\//);
    expect(adminUploadPath(req, { ...body, slot: 1 })).not.toBe(firstPath);
    expect(adminUploadPath(req, { ...body, slot: 2 })).toBeNull();
  });

  it("binds the grant to its connection, expiration, download limit and group", () => {
    vi.stubEnv("ADMIN_TOTP_SECRET", secret);
    vi.stubEnv("TRUST_CLOUDFLARE_IP", "1");
    const req = request();
    const adminGrant = mintAdminUploadGrant(secret, req, plan, null);
    const body = { ...plan, adminGrant, slot: 0 };
    expect(adminUploadPath(req, body)).not.toBeNull();
    expect(adminUploadPath(request("droplink.qenbel.site"), body)).toBeNull();
    expect(adminUploadPath(request("filelink.qenbel.site", "192.0.2.2"), body)).toBeNull();
    expect(adminUploadPath(req, { ...body, expiresMinutes: 1 })).toBeNull();
    expect(adminUploadPath(req, { ...body, maxDownloads: null })).toBeNull();
    expect(adminUploadPath(req, { ...body, groupToken: "another-group" })).toBeNull();
    expect(adminUploadPath(req, { ...body, adminGrant: `x${adminGrant}` })).toBeNull();
  });

  it("rejects expired authorizations and revokes them when the seed changes", () => {
    vi.useFakeTimers();
    vi.stubEnv("ADMIN_TOTP_SECRET", secret);
    const req = request();
    const body = { ...plan, adminGrant: mintAdminUploadGrant(secret, req, plan, null), slot: 1 };
    vi.stubEnv("ADMIN_TOTP_SECRET", "rotated test signing key");
    expect(adminUploadPath(req, body)).toBeNull();
    vi.stubEnv("ADMIN_TOTP_SECRET", secret);
    vi.advanceTimersByTime(45 * 60_000);
    expect(adminUploadPath(req, body)).toBeNull();
  });

  it("requires a bounded number of files and valid transfer settings", () => {
    expect(readAdminUploadPlan(plan)).toEqual(plan);
    expect(readAdminUploadPlan({ ...plan, count: 51 })).toBeNull();
    expect(readAdminUploadPlan({ ...plan, expiresMinutes: 0 })).toBeNull();
    expect(readAdminUploadPlan({ ...plan, maxDownloads: 0 })).toBeNull();
  });
});
