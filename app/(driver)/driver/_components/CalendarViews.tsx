import Link from "next/link";
import { DAY_NAMES } from "@/lib/availability/dates";
import { prettyTag } from "@/lib/dispatch/tags";
import { countsByDay, fmtWeekday, rangeTitle, shiftAnchor, type ScheduleRange, type ScheduleView } from "@/lib/schedule/range";
import {
  calendarHref,
  calendarLanes,
  countable,
  dayJobs,
  statusLabel,
  typeLabel,
  type CalendarJob,
  type CalendarWho,
} from "@/lib/driver/calendar-view";

/**
 * Server-rendered views for /driver/calendar. Links only; no client state.
 * Built for an iPad in a truck: every control is at least 48px tall, text is
 * heavy and high-contrast, and the signed-in driver's own jobs carry a pink
 * bar and a "Yours" tag so they stand out among everyone else's.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sizeLabel = (s: string) => s.replace("yd", " yd");

export function CalendarNav({
  view,
  anchor,
  range,
  who,
}: {
  view: ScheduleView;
  anchor: string;
  range: ScheduleRange;
  who: CalendarWho;
}) {
  const unit = view === "month" ? "month" : view === "week" ? "week" : "day";
  const step =
    "cl-btn grid min-h-12 min-w-12 place-items-center border-2 border-ink bg-surface px-3 text-[15px] font-extrabold text-ink hover:bg-tint";
  const seg = (on: boolean) =>
    `cl-btn grid min-h-12 flex-1 place-items-center border-2 border-ink px-3 text-[13px] font-extrabold uppercase tracking-[0.06em] ${
      on ? "bg-ink text-surface" : "bg-surface text-ink hover:bg-tint"
    }`;
  return (
    <div className="flex flex-col gap-3" data-calendar-nav="">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={calendarHref(view, shiftAnchor(view, anchor, -1), who)} aria-label={`Previous ${unit}`} className={step}>
          ←
        </Link>
        <Link href={calendarHref(view, undefined, who)} className={step}>
          Today
        </Link>
        <Link href={calendarHref(view, shiftAnchor(view, anchor, 1), who)} aria-label={`Next ${unit}`} className={step}>
          →
        </Link>
        <h1 className="ml-1 text-[20px] font-black leading-tight tracking-[-0.02em] md:text-[24px]" data-range-title="">
          {rangeTitle(view, range)}
        </h1>
      </div>
      <div className="flex flex-col gap-2 md:flex-row">
        <nav aria-label="Calendar view" className="flex gap-1.5 md:flex-1">
          {(["day", "week", "month"] as const).map((v) => (
            <Link key={v} href={calendarHref(v, anchor, who)} aria-current={view === v ? "page" : undefined} className={seg(view === v)}>
              {v === "day" ? "Day" : v === "week" ? "Week" : "Month"}
            </Link>
          ))}
        </nav>
        <nav aria-label="Whose jobs" className="flex gap-1.5 md:flex-1">
          <Link href={calendarHref(view, anchor, "all")} aria-current={who === "all" ? "true" : undefined} data-who="all" className={seg(who === "all")}>
            All drivers
          </Link>
          <Link href={calendarHref(view, anchor, "mine")} aria-current={who === "mine" ? "true" : undefined} data-who="mine" className={seg(who === "mine")}>
            My jobs
          </Link>
        </nav>
      </div>
    </div>
  );
}

function Chip({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <span className={`px-1.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide ${className}`}>{children}</span>;
}

/**
 * One job. The driver's own job links to its job page (everything, exactly as
 * the Jobs tab shows it). Anyone else's job is not a link, and shows the
 * customer's details only when the database sent them (staff/owner).
 */
export function CalendarJobCard({
  job,
  compact = false,
  showDriver = true,
}: {
  job: CalendarJob;
  compact?: boolean;
  showDriver?: boolean;
}) {
  const done = job.status === "completed";
  const d = job.detail;
  const body = (
    <>
      <span className="flex flex-wrap items-center gap-1.5">
        {job.is_mine && <Chip className="bg-pink text-white">Yours</Chip>}
        <Chip className={job.type === "delivery" ? "bg-teal-tint text-teal-tint-ink" : "bg-purple-tint text-purple-tint-ink"}>{typeLabel(job.type)}</Chip>
        <span className="cl-nums text-[13px] font-extrabold">{sizeLabel(job.size)}</span>
        {job.unit_number && <span className="cl-nums text-[13px] font-bold text-ink-2" data-unit="">{job.unit_number}</span>}
      </span>
      <span className={`block font-extrabold leading-tight text-ink ${compact ? "text-[14px]" : "text-[16px]"}`} data-address="">
        {job.address}
      </span>
      <span className="flex flex-wrap items-center gap-x-2 text-[12px] font-bold text-ink-2">
        <span data-stop="">{job.route_order !== null ? `Stop ${job.route_order}` : "No stop yet"}</span>
        <span data-status="">{done ? "✓ Done" : statusLabel(job.status)}</span>
        {showDriver && <span data-driver="">{job.driver_name ?? "Unassigned"}</span>}
      </span>
      {job.job_tags.length > 0 && (
        <span className="flex flex-wrap gap-1" data-tags="">
          {job.job_tags.map((t) => (
            <Chip key={t} className="bg-tint text-ink-2">
              {prettyTag(t)}
            </Chip>
          ))}
        </span>
      )}
      {d && (d.customer_name || d.customer_company) && (
        <span className="block text-[13px] font-bold text-ink" data-customer="">
          {[d.customer_name, d.customer_company].filter(Boolean).join(" · ")}
        </span>
      )}
      {d?.placement_notes && (
        <span className={`block text-[12px] text-ink-2 ${compact ? "truncate" : ""}`} data-notes="">
          {d.placement_notes}
        </span>
      )}
    </>
  );
  const cls = `flex flex-col gap-1.5 border-2 border-l-8 bg-surface p-3 ${
    job.is_mine ? "border-pink border-l-pink" : "border-line-strong border-l-line-strong"
  } ${done ? "opacity-60" : ""}`;
  const data = { "data-job-id": job.id, "data-mine": job.is_mine ? "true" : "false", "data-full": job.full_detail ? "true" : "false" };
  return job.is_mine ? (
    <Link href={`/driver/${job.id}`} className={`${cls} min-h-12 hover:bg-tint`} {...data}>
      {body}
    </Link>
  ) : (
    <div className={cls} {...data}>
      {body}
    </div>
  );
}

export function DayView({ day, jobs, who }: { day: string; jobs: CalendarJob[]; who: CalendarWho }) {
  const todays = jobs.filter((j) => j.scheduled_date === day);
  if (who === "mine") {
    const mine = calendarLanes(todays).flatMap((l) => l.jobs);
    return mine.length === 0 ? (
      <p className="border-2 border-line-strong bg-surface p-4 text-[15px] font-bold text-ink-2">No jobs for you this day.</p>
    ) : (
      <ul className="flex flex-col gap-3" data-day-list="">
        {mine.map((j) => (
          <li key={j.id}>
            <CalendarJobCard job={j} showDriver={false} />
          </li>
        ))}
      </ul>
    );
  }
  const lanes = calendarLanes(todays);
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" data-day-lanes="">
      {lanes.map((lane) => (
        <section
          key={lane.driverId ?? "unassigned"}
          data-lane={lane.name}
          className={`flex flex-col gap-2 border-2 p-3 ${lane.mine ? "border-pink bg-pink-tint" : lane.driverId ? "border-line-strong bg-surface-2" : "border-orange bg-surface-2"}`}
        >
          <h2 className="flex items-baseline justify-between gap-2 text-[16px] font-black">
            <span>
              {lane.name}
              {lane.mine && <span className="ml-2 align-middle text-[11px] font-extrabold uppercase tracking-wide text-pink-tint-ink">You</span>}
            </span>
            <span className="cl-nums text-[13px] font-bold text-ink-2">{plural(lane.jobs.length, "job", "jobs")}</span>
          </h2>
          {lane.jobs.length === 0 ? (
            <p className="text-[13px] font-bold text-ink-2">{lane.driverId ? "No jobs" : "Nothing unassigned"}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {lane.jobs.map((j) => (
                <li key={j.id}>
                  <CalendarJobCard job={j} showDriver={false} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

/**
 * Seven day columns side by side on a landscape tablet; one day under the
 * next on a portrait tablet or phone, where seven columns would be too narrow
 * to read.
 */
export function WeekView({ range, jobs, who, today }: { range: ScheduleRange; jobs: CalendarJob[]; who: CalendarWho; today: string }) {
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-7 lg:gap-2" data-week-grid="">
      {range.days.map((d) => {
        const list = dayJobs(jobs, d);
        const isToday = d === today;
        return (
          <section key={d} data-week-day={d} className={`flex min-w-0 flex-col gap-2 border-2 bg-surface-2 p-2 ${isToday ? "border-ink" : "border-line-strong"}`}>
            <Link
              href={calendarHref("day", d, who)}
              data-day={d}
              className={`cl-btn flex min-h-12 items-center justify-between gap-2 px-2 text-[15px] font-black ${isToday ? "bg-ink text-surface" : "text-ink hover:bg-tint"}`}
            >
              <span>
                {fmtWeekday(d)}
                {isToday && <span className="ml-1.5 text-[11px] uppercase tracking-wide">Today</span>}
              </span>
              <span className="cl-nums text-[12px] font-bold">{list.length}</span>
            </Link>
            {list.length === 0 ? (
              <p className="px-2 pb-1 text-[13px] font-bold text-ink-3">No jobs</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {list.map((j) => (
                  <li key={j.id}>
                    <CalendarJobCard job={j} compact />
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function MonthView({ range, jobs, who, today }: { range: ScheduleRange; jobs: CalendarJob[]; who: CalendarWho; today: string }) {
  const counts = countsByDay(countable(jobs));
  const mineCounts = countsByDay(countable(jobs.filter((j) => j.is_mine)));
  return (
    <div className="border-2 border-line-strong bg-surface">
      <div className="grid grid-cols-7 gap-px bg-line-strong p-px">
        {DAY_NAMES.map((d) => (
          <div key={d} className="bg-surface py-2 text-center text-[12px] font-extrabold uppercase tracking-[0.08em] text-ink-2">
            {d}
          </div>
        ))}
        {range.cells!.map((cell) => {
          const c = counts.get(cell.date);
          const m = mineCounts.get(cell.date);
          const mine = m ? m.deliveries + m.pickups : 0;
          const isToday = cell.date === today;
          return (
            <Link
              key={cell.date}
              href={calendarHref("day", cell.date, who)}
              data-day={cell.date}
              className={`flex min-h-[72px] min-w-0 flex-col gap-0.5 overflow-hidden p-1.5 hover:outline hover:outline-2 hover:outline-ink md:min-h-[104px] md:p-2 ${
                cell.inMonth ? "bg-surface" : "bg-bg"
              } ${isToday ? "outline outline-[3px] -outline-offset-[3px] outline-ink" : ""}`}
            >
              <span className={`cl-nums text-[16px] font-black ${cell.inMonth ? "text-ink" : "text-ink-3"}`}>{cell.dayOfMonth}</span>
              {c && c.deliveries > 0 && (
                <span className="text-[12px] font-extrabold text-teal-tint-ink" data-count="deliveries">
                  <span className="hidden md:inline">{plural(c.deliveries, "delivery", "deliveries")}</span>
                  <span className="md:hidden">{c.deliveries} del</span>
                </span>
              )}
              {c && c.pickups > 0 && (
                <span className="text-[12px] font-extrabold text-purple-tint-ink" data-count="pickups">
                  <span className="hidden md:inline">{plural(c.pickups, "pickup", "pickups")}</span>
                  <span className="md:hidden">{c.pickups} pick</span>
                </span>
              )}
              {who === "all" && mine > 0 && (
                <span className="mt-auto self-start bg-pink px-1 text-[11px] font-extrabold uppercase text-white" data-count="mine">
                  {mine} yours
                </span>
              )}
            </Link>
          );
        })}
      </div>
    </div>
  );
}
