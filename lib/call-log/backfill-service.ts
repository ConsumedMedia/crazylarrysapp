import type { SupabaseClient } from "@supabase/supabase-js";
import {
  BACKFILL_MAX_REQUESTS,
  BackfillDbError,
  EXISTING_ROW_COLUMNS,
  existingRowsFrom,
  type BackfillDeps,
} from "./backfill";
import { createQuoClient } from "./quo-api";

/**
 * The backfill's real dependencies: the throttled read-only Quo client and the
 * service-role database client. Shared by the 10-minute cron
 * (runQuoBackfill in lib/cron/jobs.ts) and the manual catch-up script, so both
 * read rows and write through ingest_quo_call_event(..., 'backfill') the same
 * way. Error codes only; never row values.
 */
export function serviceBackfillDeps(service: Pick<SupabaseClient, "from" | "rpc">, key: string): BackfillDeps {
  return {
    client: createQuoClient({ key, maxRequests: BACKFILL_MAX_REQUESTS, minIntervalMs: 200 }),
    now: () => Date.now(),
    retentionDays: async () => {
      const { data, error } = await service.rpc("call_transcript_retention_days");
      if (error) throw new BackfillDbError(error.code ?? "retention_failed");
      return data as number;
    },
    readRows: async (ids) => {
      const { data, error } = await service.from("call_transcripts").select(EXISTING_ROW_COLUMNS).in("quo_call_id", ids);
      if (error) throw new BackfillDbError(error.code ?? "select_failed");
      return existingRowsFrom((data ?? []) as unknown as Array<Record<string, unknown>>);
    },
    ingest: async (callId, runId, event) => {
      const { error } = await service.rpc("ingest_quo_call_event", {
        p_call_id: callId,
        p_webhook_id: runId,
        p_event: event,
        p_source: "backfill",
      });
      if (error) throw new BackfillDbError(error.code ?? "ingest_failed");
    },
  };
}
