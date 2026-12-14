/** Display helpers for the call log. Pure, so the page logic is testable. */

import { formatYardTime } from "@/lib/time/yard";

/**
 * Shown where a transcript was, once the purge has removed its text: the day
 * it was removed, in the yard's time. Not a number of days, which owners can
 * change after the fact.
 */
export function transcriptRemovedText(purgedAt: string): string {
  return `Transcript removed on ${formatYardTime(purgedAt, { month: "short", day: "numeric", year: "numeric" })}`;
}

/**
 * The call log's retention line. days = call_transcript_retention_days() as
 * staff read it (null if it couldn't be read); removalOn =
 * CL_CALL_TRANSCRIPT_PURGE_ENABLED as this server sees it (read only).
 */
export function retentionLine(days: number | null, removalOn: boolean): string {
  if (days === null) return "How long transcripts are kept couldn't be read just now.";
  return `Transcripts are kept ${days} days; calls older than that can't be played here. Automatic removal is ${removalOn ? "on" : "off"}.`;
}

/** Quo statuses that mean an incoming call nobody picked up. */
const MISSED_STATUSES = new Set(["missed", "unanswered", "abandoned", "no-answer"]);

export function isMissedCall(direction: string | null, status: string | null): boolean {
  return direction === "incoming" && status !== null && MISSED_STATUSES.has(status);
}

/** Stored summary is one line per Quo summary point. */
export function summaryLines(summary: string | null): string[] {
  return (summary ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
}

export function callLabel(direction: string | null, status: string | null, hasVoicemail: boolean | null): string {
  if (isMissedCall(direction, status)) return hasVoicemail ? "Missed · voicemail" : "Missed";
  if (direction === "outgoing") return "Outgoing";
  if (direction === "incoming") return "Incoming";
  return "Call";
}
