import "server-only";
import { createClient } from "@/lib/supabase/server";
import { requireStaff } from "@/lib/auth/requireStaff";
import type { QuoSyncStatus } from "./sync-status";

/**
 * Reads the one quo_sync_status row as the signed-in staff user (RLS: staff
 * read). Null when it can't be read (migration 20261201000000 not applied,
 * or any error), so /call-log shows "status unavailable" instead of failing.
 */
export async function readQuoSyncStatus(): Promise<QuoSyncStatus | null> {
  await requireStaff();
  try {
    const { data, error } = await createClient()
      .from("quo_sync_status")
      .select("last_webhook_at, last_backfill_at, last_backfill_ok, last_backfill_error")
      .eq("id", 1)
      .maybeSingle();
    if (error || !data) return null;
    return data as QuoSyncStatus;
  } catch {
    return null;
  }
}
