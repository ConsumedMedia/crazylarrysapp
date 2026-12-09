import { listCalendarJobs } from "@/lib/driver/calendar";
import { parseCalendarView, parseWho, visibleJobs } from "@/lib/driver/calendar-view";
import { parseAnchor, rangeFor } from "@/lib/schedule/range";
import { yardToday } from "@/lib/time/yard";
import { CalendarNav, DayView, MonthView, WeekView } from "../_components/CalendarViews";

export const dynamic = "force-dynamic";
export const metadata = { title: "Calendar · Crazy Larry's" };

type SP = { view?: string; date?: string; who?: string };

/**
 * Every driver's jobs by day, week or month. Opens on this week, all drivers,
 * with the signed-in driver's own jobs highlighted; "My jobs" is one tap away.
 * View, date and whose jobs live in the URL. listCalendarJobs checks the
 * driver session; the database decides which fields each row carries.
 */
export default async function DriverCalendarPage({ searchParams }: { searchParams: SP }) {
  // "Today" is the yard's (America/New_York), never UTC's.
  const today = yardToday();
  const view = parseCalendarView(searchParams.view);
  const who = parseWho(searchParams.who);
  const anchor = parseAnchor(searchParams.date, today);
  const range = rangeFor(view, anchor);

  const result = await listCalendarJobs(range.from, range.to);
  const jobs = visibleJobs(result.jobs, who);

  return (
    <div className="cl-fade-in flex flex-col gap-4">
      <CalendarNav view={view} anchor={anchor} range={range} who={who} />
      {result.refused ? (
        <p className="border-2 border-orange bg-orange-tint p-4 text-[15px] font-bold text-orange-tint-ink" data-refused="">
          The calendar isn&apos;t available while your driver account is inactive. Talk to the office.
        </p>
      ) : (
        <>
          {view === "day" && <DayView day={anchor} jobs={jobs} who={who} />}
          {view === "week" && <WeekView range={range} jobs={jobs} who={who} today={today} />}
          {view === "month" && <MonthView range={range} jobs={jobs} who={who} today={today} />}
        </>
      )}
    </div>
  );
}
