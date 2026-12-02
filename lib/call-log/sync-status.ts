import type { BackfillResult } from "./backfill";

/**
 * "Last checked" for /call-log: when Quo was last heard from, read from the
 * one-row table public.quo_sync_status (migration 20261201000000).
 *
 *   last_webhook_at   a call event was stored by the webhook
 *   last_backfill_at  the 10-minute backfill last ran (only while its flag is on)
 *
 * Writes go through two service_role functions and never throw: a status
 * write that fails must not fail the webhook delivery or the cron run.
 */

export interface QuoSyncStatus {
  last_webhook_at: string | null;
  last_backfill_at: string | null;
  last_backfill_ok: boolean | null;
  last_backfill_error: string | null;
}

/** Past this, the line shows a warning. */
export const QUO_STALE_AFTER_MINUTES = 30;

type Rpc = (name: string, args?: Record<string, unknown>) => PromiseLike<{ error: unknown }>;

/** After the webhook stored a call event. Never throws; false when the write failed. */
export async function recordWebhookHeard(rpc: Rpc): Promise<boolean> {
  try {
    const { error } = await rpc("record_quo_webhook_heard");
    return !error;
  } catch {
    return false;
  }
}

/** What a backfill run stores, or null for a run that didn't happen (flag off). */
export function backfillRunStatus(r: BackfillResult): { ok: boolean; error: string | null } | null {
  if (!r.enabled) return null;
  if (r.ok) return { ok: true, error: null };
  const code = (r.error ?? "").toLowerCase();
  return { ok: false, error: /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown" };
}

/** After a cron run. Never throws. */
export async function recordBackfillRun(rpc: Rpc, r: BackfillResult): Promise<"recorded" | "skipped" | "failed"> {
  const s = backfillRunStatus(r);
  if (!s) return "skipped";
  try {
    const { error } = await rpc("record_quo_backfill_run", { p_ok: s.ok, p_error: s.error });
    return error ? "failed" : "recorded";
  } catch {
    return "failed";
  }
}

/** "just now", "4 min ago", "2 h ago", "3 days ago". A time in the future reads "just now". */
export function ago(iso: string, nowMs: number): string {
  const ms = nowMs - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

export interface QuoSyncLine {
  text: string;
  /** Set when staff should know the call log may be missing calls. */
  warning: string | null;
}

/**
 * The line on /call-log. `status` null means the status couldn't be read.
 * `backfillEnabled` is CL_QUO_BACKFILL_ENABLED: while it's off nothing checks
 * Quo, whatever the stored times say.
 */
export function quoSyncLine(status: QuoSyncStatus | null, nowMs: number, backfillEnabled: boolean): QuoSyncLine {
  if (!status) {
    return { text: "Quo: status unavailable", warning: "Can't tell when Quo was last checked. New calls may be missing." };
  }
  const checked = status.last_backfill_at ? `last checked ${ago(status.last_backfill_at, nowMs)}` : "never checked";
  const heard = status.last_webhook_at ? `last call event ${ago(status.last_webhook_at, nowMs)}` : "no call events yet";
  const text = `Quo: ${checked} · ${heard}`;

  if (!backfillEnabled) {
    return { text, warning: "Automatic checks are off. Calls the webhook misses won't be filled in." };
  }
  if (!status.last_backfill_at) {
    return { text, warning: "Quo hasn't been checked yet. New calls may be missing." };
  }
  if (status.last_backfill_ok === false) {
    return { text, warning: `The last check failed (${status.last_backfill_error ?? "unknown"}). New calls may be missing.` };
  }
  const age = nowMs - Date.parse(status.last_backfill_at);
  if (!Number.isFinite(age) || age > QUO_STALE_AFTER_MINUTES * 60_000) {
    return { text, warning: `Quo hasn't been checked for over ${QUO_STALE_AFTER_MINUTES} minutes. New calls may be missing.` };
  }
  return { text, warning: null };
}
