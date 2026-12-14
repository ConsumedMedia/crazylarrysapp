import "server-only";
import { assertStaff } from "@/lib/auth/requireStaff";
import { createClient } from "@/lib/supabase/server";
import { readQuoApiKey } from "./config";
import { createQuoClient } from "./quo-api";
import type { RecordingDeps } from "./recordings";
import { isPastRetention } from "./retention-shared";

/**
 * The real dependencies for /call-log's recording routes. The call row is read
 * with the staff member's OWN session, so call_transcripts' staff-only RLS
 * applies on top of assertStaff. call_past_retention is the database's own
 * rule (migration 20261211000000); anything but an explicit false counts as
 * past, so Quo is never asked for an old call. Quo is asked with a small request budget:
 * one listing per request (plus a retry), never a loop.
 */
export function recordingDeps(): RecordingDeps {
  return {
    assertStaff,
    callFor: async (rowId) => {
      const { data, error } = await createClient()
        .from("call_transcripts")
        .select("quo_call_id, call_past_retention")
        .eq("id", rowId)
        .maybeSingle();
      if (error || !data) return null;
      const r = data as { quo_call_id?: unknown; call_past_retention?: unknown };
      const id = r.quo_call_id;
      if (typeof id !== "string" || id === "") return null;
      return { quoCallId: id, pastRetention: isPastRetention(r.call_past_retention) };
    },
    quoKey: () => readQuoApiKey(),
    quoClient: (key) => createQuoClient({ key, maxRequests: 3, maxRetries: 1, timeoutMs: 10_000 }),
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
  };
}
