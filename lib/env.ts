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
  get cronSecret() {
    return process.env.CRON_SECRET;
  },
  get shareCodeSecret() {
    const secret = process.env.SHARE_CODE_SECRET;
    return secret && secret.length >= 32 ? secret : undefined;
  },
  get siteUrl() {
    return new URL(process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").origin;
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
   * Optional app storage budget in bytes, below the Supabase plan's storage allowance.
   */
  get storageQuotaBytes(): number | null {
    const raw = process.env.STORAGE_QUOTA_BYTES;
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  },
};
