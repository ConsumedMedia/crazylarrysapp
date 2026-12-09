/**
 * Driver calendar (/driver/calendar): the job shape, URL parsing and
 * grouping. Pure and client-safe: no clock, no database. Range maths comes
 * from lib/schedule/range.ts (shared with the admin /schedule), never copied.
 *
 * Privacy: the database function driver_calendar_jobs already NULLs every
 * hidden field on other drivers' jobs for a plain driver. toCalendarJob()
 * drops them again whenever full_detail is false, so a row can never carry a
 * customer's name, phone, email, notes, debris type, payment or booking status
 * into the page unless the database said this caller may see it.
 */
import { byRoute, viewHref, type ScheduleView } from "@/lib/schedule/range";

export const CALENDAR_BASE = "/driver/calendar";

export type CalendarWho = "all" | "mine";

/** One row of driver_calendar_jobs(from, to), as the page uses it. */
export interface CalendarJob {
  id: string;
  type: "delivery" | "pickup";
  status: "unassigned" | "assigned" | "completed";
  scheduled_date: string;
  route_order: number | null;
  driver_id: string | null;
  driver_name: string | null;
  is_mine: boolean;
  full_detail: boolean;
  size: string;
  address: string;
  unit_number: string | null;
  job_tags: string[];
  /** Full detail only (the caller's own job, or the caller is staff/owner); otherwise null. */
  detail: CalendarJobDetail | null;
}

export interface CalendarJobDetail {
  booking_id: string | null;
  booking_status: string | null;
  payment_status: string | null;
  customer_name: string | null;
  customer_company: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  placement_notes: string | null;
  debris_type: string | null;
}

/** Maps one database row. Hidden fields are kept only when full_detail is true. */
export function toCalendarJob(r: Record<string, unknown>): CalendarJob {
  const full = r.full_detail === true;
  const str = (k: string) => ((r[k] as string | null | undefined) ?? null);
  return {
    id: r.job_id as string,
    type: r.job_type as CalendarJob["type"],
    status: r.job_status as CalendarJob["status"],
    scheduled_date: r.scheduled_date as string,
    route_order: (r.route_order as number | null) ?? null,
    driver_id: str("driver_id"),
    driver_name: str("driver_name"),
    is_mine: r.is_mine === true,
    full_detail: full,
    size: r.size as string,
    address: r.delivery_address as string,
    unit_number: str("unit_number"),
    job_tags: Array.isArray(r.job_tags) ? (r.job_tags as string[]) : [],
    detail: full
      ? {
          booking_id: str("booking_id"),
          booking_status: str("booking_status"),
          payment_status: str("payment_status"),
          customer_name: str("customer_name"),
          customer_company: str("customer_company"),
          customer_phone: str("customer_phone"),
          customer_email: str("customer_email"),
          placement_notes: str("placement_notes"),
          debris_type: str("debris_type"),
        }
      : null,
  };
}

/** Week unless the URL says day or month (drivers plan a week at a time). */
export function parseCalendarView(v: string | undefined): ScheduleView {
  return v === "day" || v === "month" ? v : "week";
}

/** All drivers unless the URL says mine. */
export function parseWho(v: string | undefined): CalendarWho {
  return v === "mine" ? "mine" : "all";
}

export function calendarHref(view: ScheduleView, date: string | undefined, who: CalendarWho): string {
  return viewHref(CALENDAR_BASE, view, date, { who });
}

/** What the toggle shows: every job, or only the signed-in driver's. */
export function visibleJobs(jobs: CalendarJob[], who: CalendarWho): CalendarJob[] {
  return who === "mine" ? jobs.filter((j) => j.is_mine) : jobs;
}

/** For the count lines: driver_calendar_jobs never returns cancelled rows. */
export function countable(jobs: CalendarJob[]) {
  return jobs.map((j) => ({ type: j.type, status: j.status, scheduled_date: j.scheduled_date, booking_status: j.detail?.booking_status ?? null }));
}

export interface CalendarLane {
  /** null = the Unassigned lane. */
  driverId: string | null;
  name: string;
  mine: boolean;
  jobs: CalendarJob[];
}

/**
 * One lane per driver who has a job in the list: the signed-in driver's own
 * lane first, then the others by name, then Unassigned last (always present,
 * so "nothing unassigned" is said rather than a lane going missing). Stops in
 * route order inside each lane. A plain driver can't list drivers, so a
 * driver with no jobs in range has no lane.
 */
export function calendarLanes(jobs: CalendarJob[]): CalendarLane[] {
  const byDriver = new Map<string, CalendarLane>();
  const unassigned: CalendarLane = { driverId: null, name: "Unassigned", mine: false, jobs: [] };
  for (const j of jobs) {
    if (!j.driver_id) {
      unassigned.jobs.push(j);
      continue;
    }
    let lane = byDriver.get(j.driver_id);
    if (!lane) {
      lane = { driverId: j.driver_id, name: j.driver_name ?? "Driver", mine: false, jobs: [] };
      byDriver.set(j.driver_id, lane);
    }
    if (j.is_mine) lane.mine = true;
    lane.jobs.push(j);
  }
  const lanes = Array.from(byDriver.values()).sort((a, b) => (a.mine !== b.mine ? (a.mine ? -1 : 1) : a.name.localeCompare(b.name)));
  for (const l of lanes) l.jobs.sort(byRoute);
  unassigned.jobs.sort(byRoute);
  return [...lanes, unassigned];
}

/**
 * One day's jobs for the week columns: the signed-in driver's first, then by
 * driver name (unassigned last), each driver's in route order.
 */
export function dayJobs(jobs: CalendarJob[], day: string): CalendarJob[] {
  return calendarLanes(jobs.filter((j) => j.scheduled_date === day)).flatMap((l) => l.jobs);
}

/** "Delivery" / "Pickup". */
export const typeLabel = (t: CalendarJob["type"]) => (t === "delivery" ? "Delivery" : "Pickup");

export function statusLabel(s: CalendarJob["status"]): string {
  return s === "completed" ? "Done" : s === "assigned" ? "Assigned" : "Unassigned";
}
