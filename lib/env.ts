import "server-only";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const serverEnv = {
  get supabaseUrl() {
    return process.env.SUPABASE_URL || required("NEXT_PUBLIC_SUPABASE_URL");
  },
  get supabaseServiceRoleKey() {
    return required("SUPABASE_SERVICE_ROLE_KEY");
  },
  get legacyStorageAnonKey() {
    // Read the legacy public-prefixed variable at runtime so Next does not inline it into Workers builds.
    return process.env.SUPABASE_STORAGE_ANON_KEY
      || (Reflect.get(process.env, "NEXT_PUBLIC_SUPABASE_ANON_KEY") as string | undefined);
  },
  get cronSecret() {
    return process.env.CRON_SECRET;
  },
  get siteUrl() {
    return new URL(process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").origin;
  },
  get r2BucketName() {
    return process.env.R2_BUCKET_NAME;
  },
  get r2Credentials() {
    const accountId = required("R2_ACCOUNT_ID");
    if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error("Invalid R2 account ID.");
    return {
      accountId,
      accessKeyId: required("R2_ACCESS_KEY_ID"),
      secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
    };
  },
  /**
   * Base32 TOTP secret for the admin override code. Optional by design —
   * if it's not configured, adminCode is simply never accepted and every
   * upload is held to the standard limits. Never sent to the browser.
   */
  get adminTotpSecret(): string | null {
    return process.env.ADMIN_TOTP_SECRET || null;
  },
  /**
   * Override for DEFAULT_STORAGE_QUOTA_BYTES (lib/constants.ts) — set this
   * to your actual Supabase plan's storage quota in bytes if it differs
   * from the 1 GB default. Optional; falls back to the default when unset
   * or not a valid positive number.
   */
  get storageQuotaBytes(): number | null {
    const raw = process.env.STORAGE_QUOTA_BYTES;
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  },
};
