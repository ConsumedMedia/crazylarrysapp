import { QUO_CATCHUP_MAX_DAYS } from "./config";
import type { BackfillDeps, BackfillEvent } from "./backfill";

/**
 * The manual Quo catch-up (scripts/quo-backfill-catchup.ts): the same
 * backfillOnce the 10-minute cron runs, with a longer lookback, started by a
 * person. Same reads, same mapper and redaction, same fill-only
 * ingest_quo_call_event(..., 'backfill'), so running it twice writes nothing
 * the second time.
 *
 * Exactly one of --dry-run (reads only; lists what it would write) or --write
 * must be given: with neither it refuses, so a bare run can't write.
 */

export type CatchupMode = "dry-run" | "write";
export interface CatchupArgs {
  days: number;
  mode: CatchupMode;
}

export const CATCHUP_USAGE =
  "usage: npx vite-node -c vitest.config.ts scripts/quo-backfill-catchup.ts --days <1-" +
  QUO_CATCHUP_MAX_DAYS +
  "> (--dry-run | --write)";

export function parseCatchupArgs(argv: string[]): CatchupArgs | { error: string } {
  let days: string | undefined;
  const modes = new Set<CatchupMode>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (a === "--dry-run") modes.add("dry-run");
    else if (a === "--write") modes.add("write");
    else if (a === "--days") {
      if (days !== undefined) return { error: "--days given twice" };
      days = argv[++i];
      if (days === undefined) return { error: "--days needs a number" };
    } else if (a.startsWith("--days=")) {
      if (days !== undefined) return { error: "--days given twice" };
      days = a.slice("--days=".length);
    } else return { error: `unknown argument: ${a}` };
  }
  if (modes.size !== 1) return { error: "give exactly one of --dry-run or --write" };
  if (days === undefined) return { error: "--days is required" };
  if (!/^\d+$/.test(days)) return { error: "--days must be a whole number" };
  const n = Number(days);
  if (n < 1 || n > QUO_CATCHUP_MAX_DAYS) return { error: `--days must be 1 to ${QUO_CATCHUP_MAX_DAYS}` };
  return { days: n, mode: Array.from(modes)[0] };
}

/** One call the run would write (dry run) or wrote. Field names and counts only, never text. */
export interface CatchupWrite {
  callId: string;
  newRow: boolean;
  fields: string[];
  segments: number[] | null;
}

/**
 * Wraps the real dependencies. Every read goes through unchanged. In a dry
 * run the ingest is NOT called; in a write run it is, and only a successful
 * write is listed.
 */
export function catchupDeps(real: BackfillDeps, mode: CatchupMode): { deps: BackfillDeps; writes: CatchupWrite[] } {
  const writes: CatchupWrite[] = [];
  const existing = new Set<string>();
  const deps: BackfillDeps = {
    client: real.client,
    now: real.now,
    retentionDays: real.retentionDays,
    readRows: async (ids) => {
      const rows = await real.readRows(ids);
      rows.forEach((_row, id) => existing.add(id));
      return rows;
    },
    ingest: async (callId: string, runId: string, event: BackfillEvent) => {
      if (mode === "write") await real.ingest(callId, runId, event);
      writes.push({
        callId,
        newRow: !existing.has(callId),
        fields: Object.keys(event).filter((k) => k !== "transcript_segments").sort(),
        segments: event.transcript_segments ? event.transcript_segments.map((s) => s.lines.length) : null,
      });
    },
  };
  return { deps, writes };
}

export function describeWrite(w: CatchupWrite): string {
  const seg = w.segments === null ? "no transcript" : `transcript: ${w.segments.length} segment(s), ${w.segments.join("+")} line(s)`;
  return `${w.callId}  ${w.newRow ? "NEW ROW " : "fill-in "}  ${seg}  fields: ${w.fields.join(", ") || "(none)"}`;
}
