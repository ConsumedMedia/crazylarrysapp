import Link from "next/link";
import { DAY_NAMES } from "@/lib/availability/dates";
import type { CalendarBlock } from "@/lib/availability/blocks";
import {
  countsByDay,
  fmtWeekday,
  lanesFor,
  rangeTitle,
  scheduleHref,
  shiftAnchor,
  type DriverLane,
  type ScheduleDriver,
  type ScheduleJob,
  type ScheduleRange,
  type ScheduleView,
  type SiteRental,
} from "@/lib/schedule/range";
import { fmtTimeOfDay } from "@/lib/availability/block-time";

/** Server-rendered views for /schedule. Links only; no client state. */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function blockLabel(b: CalendarBlock): string {
  return b.start_time && b.end_time
    ? `${fmtTimeOfDay(b.start_time)}–${fmtTimeOfDay(b.end_time)}`
    : b.size
      ? `${b.size.replace("yd", "yd")} closed`
      : "Closed";
}

export function ScheduleNav({ view, anchor, range }: { view: ScheduleView; anchor: string; range: ScheduleRange }) {
  const tab = (v: ScheduleView, label: string) => (
    <Link
      href={scheduleHref(v, anchor)}
      aria-current={view === v ? "page" : undefined}
      className={`cl-btn border-2 px-3 py-1.5 text-[12px] font-extrabold uppercase tracking-[0.06em] ${
        view === v ? "border-ink bg-ink text-surface" : "border-line text-ink hover:border-ink"
      }`}
    >
      {label}
    </Link>
  );
  const step = "cl-btn border-2 border-line px-3 py-1.5 text-[12px] font-extrabold hover:border-ink";
  const unit = view === "month" ? "month" : view === "week" ? "week" : "day";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Link href={scheduleHref(view, shiftAnchor(view, anchor, -1))} aria-label={`Previous ${unit}`} className={step}>
          ←
        </Link>
        <Link href={scheduleHref(view)} className={step}>
          Today
        </Link>
        <Link href={scheduleHref(view, shiftAnchor(view, anchor, 1))} aria-label={`Next ${unit}`} className={step}>
          →
        </Link>
        <h2 className="ml-2 text-[17px] font-extrabold" data-range-title="">
          {rangeTitle(view, range)}
        </h2>
      </div>
      <div className="flex gap-1.5">
        {tab("day", "Day")}
        {tab("week", "Week")}
        {tab("month", "Month")}
      </div>
    </div>
  );
}

function JobCard({ job, compact = false }: { job: ScheduleJob; compact?: boolean }) {
  const done = job.status === "completed";
  return (
    <Link
      href={`/bookings/${job.booking_id}`}
      data-job-id={job.id}
      className={`block border-2 border-line px-2 py-1.5 hover:border-ink ${done ? "bg-tint text-ink-2" : "bg-surface"}`}
    >
      <span className="flex flex-wrap items-center gap-x-1.5 text-[10px] font-extrabold uppercase tracking-wide">
        <span className={job.type === "delivery" ? "text-teal-tint-ink" : "text-purple-tint-ink"}>
          {job.type === "delivery" ? "Delivery" : "Pickup"}
        </span>
        <span className="text-ink-2">{job.size.replace("yd", " yd")}</span>
        <span className="font-bold normal-case text-ink-3" data-time="">
          {job.route_order !== null ? `Stop ${job.route_order}` : "No set time"}
        </span>
        {done && <span className="text-ink-3">✓ Done</span>}
      </span>
      <span className={`block ${compact ? "truncate text-[11px]" : "text-[13px]"} font-bold leading-tight`}>{job.address}</span>
      {!compact && <span className="block text-[12px] text-ink-2">{job.customer_name}</span>}
    </Link>
  );
}

function LaneJobs({ lane, compact }: { lane: DriverLane; compact?: boolean }) {
  if (lane.jobs.length === 0) return <p className="text-[11px] text-ink-3">{lane.driverId ? "No jobs" : "Nothing unassigned"}</p>;
  return (
    <ul className="flex flex-col gap-1.5">
      {lane.jobs.map((j) => (
        <li key={j.id}>
          <JobCard job={j} compact={compact} />
        </li>
      ))}
    </ul>
  );
}

export function MonthView({
  range,
  jobs,
  blocks,
}: {
  range: ScheduleRange;
  jobs: ScheduleJob[];
  blocks: CalendarBlock[];
}) {
  const counts = countsByDay(jobs);
  const blocksOn = (date: string) => blocks.filter((b) => b.start_date <= date && b.end_date >= date);
  return (
    <div className="border-2 border-line-strong bg-surface">
      <div className="grid grid-cols-7 gap-px bg-line p-px">
        {DAY_NAMES.map((d) => (
          <div
            key={d}
            className="bg-surface py-1.5 text-center text-[10px] font-extrabold uppercase tracking-[0.1em] text-ink-3"
          >
            {d}
          </div>
        ))}
        {range.cells!.map((cell) => {
          const covering = blocksOn(cell.date);
          const c = counts.get(cell.date);
          return (
            <Link
              key={cell.date}
              href={scheduleHref("day", cell.date)}
              data-day={cell.date}
              className={`flex min-h-[84px] min-w-0 flex-col gap-1 overflow-hidden p-1 hover:outline hover:outline-2 hover:outline-ink sm:p-1.5 ${
                cell.inMonth ? "bg-surface" : "bg-bg"
              }`}
            >
              <span className={`cl-nums text-[13px] font-extrabold ${cell.inMonth ? "text-ink" : "text-ink-3"}`}>
                {cell.dayOfMonth}
              </span>
              {covering.map((b) => (
                <span
                  key={b.id}
                  title={b.reason ?? undefined}
                  className="bg-tint px-1 py-0.5 text-[9px] font-extrabold uppercase tracking-wide text-ink-3 [overflow-wrap:anywhere]"
                >
                  {blockLabel(b)}
                </span>
              ))}
              {c && c.deliveries > 0 && (
                <span className="text-[10px] font-extrabold text-teal-tint-ink" data-count="deliveries">
                  <span className="sr-only sm:not-sr-only">{plural(c.deliveries, "delivery", "deliveries")}</span>
                  <span className="sm:hidden" aria-hidden="true">{c.deliveries} del</span>
                </span>
              )}
              {c && c.pickups > 0 && (
                <span className="text-[10px] font-extrabold text-purple-tint-ink" data-count="pickups">
                  <span className="sr-only sm:not-sr-only">{plural(c.pickups, "pickup", "pickups")}</span>
                  <span className="sm:hidden" aria-hidden="true">{c.pickups} pick</span>
                </span>
              )}
              {cell.inMonth && !c && covering.length === 0 && (
                <span className="mt-auto hidden text-[9px] text-ink-3 sm:block">0 deliveries</span>
              )}
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export function WeekView({
  range,
  jobs,
  drivers,
}: {
  range: ScheduleRange;
  jobs: ScheduleJob[];
  drivers: ScheduleDriver[];
}) {
  const lanes = lanesFor(jobs, drivers);
  return (
    <div className="overflow-x-auto border-2 border-line-strong bg-surface">
      <table className="w-full min-w-[860px] table-fixed border-collapse text-left">
        <thead>
          <tr>
            <th className="w-32 border-b-2 border-line-strong p-2 text-[10px] font-extrabold uppercase tracking-[0.1em] text-ink-3">
              Driver
            </th>
            {range.days.map((d) => (
              <th key={d} className="border-b-2 border-l border-line-strong border-l-line p-2">
                <Link href={scheduleHref("day", d)} data-day={d} className="text-[12px] font-extrabold hover:underline">
                  {fmtWeekday(d)}
                </Link>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lanes.map((lane) => (
            <tr key={lane.driverId ?? "unassigned"} data-lane={lane.name} className="border-b border-line align-top last:border-b-0">
              <th scope="row" className={`p-2 text-[12px] font-extrabold ${lane.driverId ? "" : "text-orange-tint-ink"}`}>
                {lane.name}
              </th>
              {range.days.map((d) => {
                const dayJobs = lane.jobs.filter((j) => j.scheduled_date === d);
                return (
                  <td key={d} className="border-l border-line p-1.5">
                    {dayJobs.length > 0 && <LaneJobs lane={{ ...lane, jobs: dayJobs }} compact />}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DayView({
  day,
  jobs,
  drivers,
  onSite,
}: {
  day: string;
  jobs: ScheduleJob[];
  drivers: ScheduleDriver[];
  onSite: SiteRental[];
}) {
  const lanes = lanesFor(
    jobs.filter((j) => j.scheduled_date === day),
    drivers,
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <div className="grid auto-cols-[minmax(220px,1fr)] grid-flow-col gap-3">
          {lanes.map((lane) => (
            <section
              key={lane.driverId ?? "unassigned"}
              data-lane={lane.name}
              className={`flex flex-col gap-2 border-2 bg-surface p-3 ${lane.driverId ? "border-line-strong" : "border-orange"}`}
            >
              <h3 className="flex items-baseline justify-between gap-2 text-[13px] font-extrabold">
                <span>{lane.name}</span>
                <span className="cl-nums text-[11px] font-bold text-ink-3">{plural(lane.jobs.length, "job", "jobs")}</span>
              </h3>
              <LaneJobs lane={lane} />
            </section>
          ))}
        </div>
      </div>

      {onSite.length > 0 && (
        <section className="border border-line bg-bg p-3 text-ink-2" data-on-site="">
          <h3 className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">
            Rentals on site · {onSite.length}
          </h3>
          <ul className="mt-1.5 flex flex-col gap-0.5 text-[12px]">
            {onSite.map((r) => (
              <li key={r.booking_id}>
                <Link href={`/bookings/${r.booking_id}`} className="hover:underline">
                  {r.size.replace("yd", " yd")} · {r.address} · {r.customer_name}
                  {r.status === "overdue" && <span className="font-extrabold text-orange-tint-ink"> · overdue</span>}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The day/week block list, unchanged from the old placeholder panel. */
export function BlockList({ blocks }: { blocks: CalendarBlock[] }) {
  if (blocks.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5 border-2 border-line-strong bg-surface p-4">
      {blocks.map((b) => (
        <li key={b.id} className="text-[13px]">
          <span className="font-extrabold">{b.size ? b.size.replace("yd", " yd") : "Fleet-wide"}</span>{" "}
          {b.start_time && b.end_time ? `${fmtTimeOfDay(b.start_time)}–${fmtTimeOfDay(b.end_time)}` : "closed"}{" "}
          {b.start_date}
          {b.end_date !== b.start_date && ` – ${b.end_date}`}
          {b.reason && ` · ${b.reason}`}
        </li>
      ))}
    </ul>
  );
}
