/**
 * Call transcript retention: the rules the app shares with the database
 * (migration 20261211000000). Pure and client-safe.
 *
 * The database is the authority: it reads cl_call_log_settings itself for the
 * purge (purge_call_transcripts_due) and for "past retention"
 * (call_past_retention). The app only checks what it reads back, and shows it.
 */
import { MIN_TRANSCRIPT_RETENTION_DAYS } from "./config";

export { MIN_TRANSCRIPT_RETENTION_DAYS };

/**
 * How long transcript text (transcript, transcript_dialogue,
 * transcript_segments, voicemail_transcript) is kept, counted from the call,
 * when the setting is missing or can't be read. The row itself — time,
 * number, duration, customer, summary, next steps — stays. Owners set the
 * number in Settings; the database reads it itself for the purge
 * (purge_call_transcripts_due) and for "past retention" (call_past_retention).
 */
export const DEFAULT_TRANSCRIPT_RETENTION_DAYS = 180;

/** The longest retention Settings and the database (cl_call_log_settings_retention_range) accept. */
export const MAX_TRANSCRIPT_RETENTION_DAYS = 730;

/** A whole number of days the database would accept (30 to 730). */
export function isValidRetentionDays(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_TRANSCRIPT_RETENTION_DAYS && v <= MAX_TRANSCRIPT_RETENTION_DAYS;
}

/** What call_transcript_retention_days() returned, or 180 if it isn't a valid number (as the database falls back). */
export function effectiveRetentionDays(v: unknown): number {
  return isValidRetentionDays(v) ? v : DEFAULT_TRANSCRIPT_RETENTION_DAYS;
}

/**
 * A call's "past retention" as the database computed it (call_past_retention).
 * Only an explicit false means "still within retention": anything else (true,
 * missing, null) counts as past, so a recording is never fetched by mistake.
 */
export function isPastRetention(v: unknown): boolean {
  return v !== false;
}
