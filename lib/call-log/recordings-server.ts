import "server-only";
import { assertStaff } from "@/lib/auth/requireStaff";
import { createClient } from "@/lib/supabase/server";
import { readQuoApiKey } from "./config";
import { createQuoClient } from "./quo-api";
import type { RecordingDeps } from "./recordings";

/**
 * The real dependencies for /call-log's recording routes. The call row is read
 * with the staff member's OWN session, so call_transcripts' staff-only RLS
 * applies on top of assertStaff. Quo is asked with a small request budget:
 * one listing per request (plus a retry), never a loop.
 */
export function recordingDeps(): RecordingDeps {
  return {
    assertStaff,
    quoCallIdFor: async (rowId) => {
      const { data, error } = await createClient().from("call_transcripts").select("quo_call_id").eq("id", rowId).maybeSingle();
      if (error) return null;
      const id = (data as { quo_call_id?: unknown } | null)?.quo_call_id;
      return typeof id === "string" && id !== "" ? id : null;
    },
    quoKey: () => readQuoApiKey(),
    quoClient: (key) => createQuoClient({ key, maxRequests: 3, maxRetries: 1, timeoutMs: 10_000 }),
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
  };
}
