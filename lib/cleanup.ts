import "server-only";
import { getSupabaseAdmin } from "./supabase-admin";
import { CLEANUP_BATCH_SIZE } from "./constants";
import { removeObject } from "./storage";

export interface CleanupSummary {
  removed: number;
  failed: number;
}

interface CleanupCandidate {
  id: string;
  storage_path: string;
}

export async function runCleanupSweep(): Promise<CleanupSummary> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin.rpc("claim_cleanup", { p_limit: CLEANUP_BATCH_SIZE });
  if (error) throw error;
  const candidates = (data ?? []) as CleanupCandidate[];
  const removed: string[] = [];

  for (const row of candidates) {
    try {
      await removeObject(row.storage_path);
      removed.push(row.id);
    } catch {
      console.error("cleanup: object deletion failed", row.id);
    }
  }

  if (removed.length) {
    const { error: updateError } = await admin.from("files").update({ status: "deleted" })
      .in("id", removed).eq("status", "deleting");
    if (updateError) throw updateError;
  }

  const now = new Date().toISOString();
  const [groups, limits, codes] = await Promise.all([
    admin.from("upload_groups").delete().lt("expires_at", now),
    admin.from("request_limits").delete().lt("reset_at", now),
    admin.from("share_codes").delete().lt("expires_at", now),
  ]);
  if (groups.error || limits.error || codes.error) console.error("cleanup: expired bookkeeping deletion failed");
  return { removed: removed.length, failed: candidates.length - removed.length };
}
