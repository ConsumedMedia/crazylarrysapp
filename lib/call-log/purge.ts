import { readCallLogStage2Flags } from "./config";
import { isValidRetentionDays } from "./retention-shared";

/** At most this many transcripts per database call, and this many calls per run (10,000 a day). */
export const PURGE_BATCH_SIZE = 500;
export const PURGE_MAX_BATCHES = 20;

/**
 * Daily transcript purge. Off unless CL_CALL_TRANSCRIPT_PURGE_ENABLED=1; this
 * code never sets or changes that variable. Needs no Quo key: it only calls
 * public.purge_call_transcripts_due(PURGE_BATCH_SIZE) with the service client,
 * at most PURGE_MAX_BATCHES times, stopping as soon as the database says
 * nothing more is due. The database reads the retention setting itself
 * (cl_call_log_settings, 180 if missing), so this code passes no number of
 * days. Migration 20261211000000.
 *
 * Never throws. A database error comes back as ok:false with the error code
 * only (no message text), so the daily cron reports it and runs its other jobs.
 * What earlier batches of the same run purged is still reported.
 */

export type PurgeRpc = (
  name: "purge_call_transcripts_due",
  args: { p_limit: number },
) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

export interface PurgeResult {
  ok: boolean;
  enabled: boolean;
  /** The days the database used; null until a batch has answered. */
  retention_days: number | null;
  purged: number;
  batches: number;
  /** True when transcripts were still due when this run stopped (they go at the next run). */
  more: boolean;
  error?: string;
}

interface BatchReply {
  retention_days: number;
  purged: number;
  more: boolean;
}

function batchReply(data: unknown): BatchReply | null {
  if (typeof data !== "object" || data === null) return null;
  const r = data as Record<string, unknown>;
  if (!isValidRetentionDays(r.retention_days)) return null;
  if (typeof r.purged !== "number" || !Number.isInteger(r.purged) || r.purged < 0 || r.purged > PURGE_BATCH_SIZE) return null;
  if (typeof r.more !== "boolean") return null;
  return { retention_days: r.retention_days, purged: r.purged, more: r.more };
}

export async function runTranscriptPurge(
  rpc: PurgeRpc,
  env: Record<string, string | undefined> = process.env,
): Promise<PurgeResult> {
  const out: PurgeResult = { ok: true, enabled: false, retention_days: null, purged: 0, batches: 0, more: false };
  if (!readCallLogStage2Flags(env).purge) return out;
  out.enabled = true;
  for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
    let res: Awaited<ReturnType<PurgeRpc>>;
    try {
      res = await rpc("purge_call_transcripts_due", { p_limit: PURGE_BATCH_SIZE });
    } catch {
      return { ...out, ok: false, error: "purge_failed network" };
    }
    if (res.error) return { ...out, ok: false, error: `purge_failed ${res.error.code ?? "unknown"}` };
    const r = batchReply(res.data);
    if (!r) return { ...out, ok: false, error: "purge_bad_result" };
    out.retention_days = r.retention_days;
    out.purged += r.purged;
    out.batches++;
    out.more = r.more;
    // Nothing purged while more is due: those rows are locked by another
    // writer right now. Leave them for tomorrow rather than spin.
    if (!r.more || r.purged === 0) break;
  }
  return out;
}
