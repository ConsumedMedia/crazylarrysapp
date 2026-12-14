/**
 * Settings → Call transcripts: types, form parsing, the daily run's local
 * time and the review wording. Pure and client-safe, so the panel and tests
 * use the same text. The database enforces the limits itself
 * (cl_call_log_settings_retention_range, migration 20261211000000).
 */
import { formatYardTime } from "@/lib/time/yard";
import { MAX_TRANSCRIPT_RETENTION_DAYS, MIN_TRANSCRIPT_RETENTION_DAYS, isValidRetentionDays } from "./retention-shared";

export interface RetentionChange {
  old_days: number;
  new_days: number;
  /** Transcripts due at new_days when it was changed. */
  transcripts_due: number;
  /** Who, by name; null when it was changed outside the app or the person can't be shown. */
  changed_by_name: string | null;
  /** No signed-in person (changed outside the app, e.g. the SQL editor). */
  outside_app: boolean;
  changed_at: string;
}

export interface CallRetentionSettings {
  days: number;
  updated_at: string | null;
  updated_by_name: string | null;
  /** The newest changes first, at most 5. null when the history couldn't be read. */
  changes: RetentionChange[] | null;
}

export type RetentionState =
  | { stage: "edit"; error?: string; message?: string }
  | { stage: "review"; days: number; expected: number; due: number };

export const RANGE_ERROR = `Enter a whole number of days from ${MIN_TRANSCRIPT_RETENTION_DAYS} to ${MAX_TRANSCRIPT_RETENTION_DAYS}.`;
export const SAME_ERROR = "That's already the setting.";

function wholeNumber(v: FormDataEntryValue | null): number | null {
  const s = String(v ?? "").trim();
  return /^\d{1,4}$/.test(s) ? Number(s) : null;
}

/** days = what the owner typed; expected = the value the page showed (the stale-value check). */
export function parseRetentionForm(
  fd: FormData,
): { ok: true; days: number; expected: number } | { ok: false; error: string } {
  const days = wholeNumber(fd.get("days"));
  const expected = wholeNumber(fd.get("expected"));
  if (days === null || !isValidRetentionDays(days)) return { ok: false, error: RANGE_ERROR };
  if (expected === null || !isValidRetentionDays(expected)) return { ok: false, error: "The page is out of date. Reload it and try again." };
  return { ok: true, days, expected };
}

/** vercel.json runs /api/cron/daily at "0 12 * * *": 12:00 UTC every day. */
export const DAILY_CRON_UTC_HOUR = 12;

/** The next daily run after `now` (12:00 UTC today, or tomorrow once that has passed). */
export function nextDailyRun(now: Date): Date {
  const run = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), DAILY_CRON_UTC_HOUR));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 1);
  return run;
}

/**
 * The next daily run in the yard's time, e.g. "Jan 15, 7:00 AM Eastern"
 * (8:00 AM while daylight saving time is on). Worked out from the yard's time
 * zone, never a fixed offset.
 */
export function nextDailyRunText(now: Date): string {
  const run = formatYardTime(nextDailyRun(now), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return `${run} Eastern`;
}

const calls = (n: number) => (n === 1 ? "1 call has" : `${n} calls have`);

/** The review step's lines, in order. */
export function reviewLines(p: { from: number; to: number; due: number; removalOn: boolean; nextRun: string }): string[] {
  const lines: string[] = [];
  if (p.to < p.from) lines.push(`Shortening from ${p.from} to ${p.to} days.`);
  else lines.push(`Lengthening from ${p.from} to ${p.to} days. Transcripts already removed don't come back.`);
  if (p.due === 0) {
    lines.push(`No call has transcript text older than ${p.to} days right now.`);
    return lines;
  }
  lines.push(`${calls(p.due)} transcript text older than ${p.to} days.`);
  lines.push(
    p.removalOn
      ? `It will be removed at the next daily run (${p.nextRun}). Removed text can't be brought back.`
      : "Automatic removal is off, so nothing is removed now. If it is switched on, this text is removed at its first run, and it can't be brought back.",
  );
  return lines;
}
