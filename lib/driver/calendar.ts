import "server-only";
import { createClient } from "@/lib/supabase/server";
import { requireDriver } from "@/lib/auth/requireDriver";
import { parseYmd } from "@/lib/availability/dates";
import { validYmd } from "@/lib/schedule/range";
import { toCalendarJob, type CalendarJob } from "./calendar-view";

/** driver_calendar_jobs refuses longer ranges; the month grid is exactly 42 days. */
const MAX_DAYS = 42;

export type CalendarResult = { refused: false; jobs: CalendarJob[] } | { refused: true; jobs: [] };

/**
 * Every driver's jobs from..to (inclusive) for the driver calendar, on the
 * driver's own session through driver_calendar_jobs (migration
 * 20261208000000). The database decides what this account sees: its own jobs
 * in full; other drivers' jobs without customer, contact, notes or payment
 * fields, unless the account is staff/owner. An inactive driver is refused
 * (42501): that comes back as { refused: true } so the page can say so.
 */
export async function listCalendarJobs(from: string, to: string): Promise<CalendarResult> {
  const f = validYmd(from);
  const t = validYmd(to);
  if (!f || !t || f > t) throw new RangeError(`calendar range: bad dates ${from}..${to}`);
  const days = Math.round((parseYmd(t).getTime() - parseYmd(f).getTime()) / 86_400_000) + 1;
  if (days > MAX_DAYS) throw new RangeError(`calendar range: ${days} days (at most ${MAX_DAYS})`);

  await requireDriver();
  const supabase = createClient();
  const { data, error } = await supabase.rpc("driver_calendar_jobs", { p_from: f, p_to: t });
  if (error) {
    if (error.code === "42501") return { refused: true, jobs: [] };
    throw new Error(`listCalendarJobs: ${error.message}`);
  }
  return { refused: false, jobs: ((data ?? []) as Array<Record<string, unknown>>).map(toCalendarJob) };
}
