/**
 * /schedule date maths. Pure and client-safe: no clock reads here. "Today"
 * is always the yard's (yardToday() in lib/time/yard.ts), passed in by the
 * caller, never a UTC "today".
 *
 * Every date is a yyyy-mm-dd calendar day. Arithmetic on calendar days is
 * done on UTC midnights (lib/availability/dates.ts), where every day is 24
 * hours, so a daylight-saving week is still exactly seven days.
 */
import { addDays, monthGrid, parseYmd, ymd, MONTH_NAMES, type MonthGridCell } from "@/lib/availability/dates";

export type ScheduleView = "day" | "week" | "month";

export function parseView(v: string | undefined): ScheduleView {
  return v === "day" || v === "week" ? v : "month";
}

/** A real yyyy-mm-dd (2026-02-31 is not), else null. */
export function validYmd(s: string | undefined): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return ymd(parseYmd(s)) === s ? s : null;
}

/** The day the view is anchored on: ?date= when valid, else the yard's today. */
export function parseAnchor(date: string | undefined, yardToday: string): string {
  return validYmd(date) ?? yardToday;
}

/** The Sunday on or before `day` (weeks are Sunday-first, like the month grid). */
export function weekStart(day: string): string {
  return addDays(day, -parseYmd(day).getUTCDay());
}

export interface ScheduleRange {
  from: string;
  to: string;
  /** Every day shown, in order. */
  days: string[];
  /** Month view only: the 42-cell grid. */
  cells: MonthGridCell[] | null;
  /** Month view only: 0-11 and the year, for the title and in-month test. */
  month: number | null;
  year: number | null;
}

function span(from: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => addDays(from, i));
}

export function rangeFor(view: ScheduleView, anchor: string): ScheduleRange {
  if (view === "month") {
    const g = monthGrid(parseYmd(anchor));
    return { from: g.from, to: g.to, days: g.cells.map((c) => c.date), cells: g.cells, month: g.month, year: g.year };
  }
  if (view === "week") {
    const from = weekStart(anchor);
    const days = span(from, 7);
    return { from, to: days[6], days, cells: null, month: null, year: null };
  }
  return { from: anchor, to: anchor, days: [anchor], cells: null, month: null, year: null };
}

/**
 * The anchor one step back (-1) or forward (+1). A month step lands on the
 * 1st, so Jan 31 + 1 month is Feb 1 (not Mar 3).
 */
export function shiftAnchor(view: ScheduleView, anchor: string, dir: -1 | 1): string {
  if (view === "day") return addDays(anchor, dir);
  if (view === "week") return addDays(anchor, 7 * dir);
  const d = parseYmd(anchor);
  return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + dir, 1)));
}

/**
 * A calendar URL under `base` with the view, the anchor date (left out for
 * "today") and any extra parameters, in that order.
 */
export function viewHref(base: string, view: ScheduleView, date?: string, extra?: Record<string, string>): string {
  const p = new URLSearchParams({ view });
  if (date) p.set("date", date);
  for (const [k, v] of Object.entries(extra ?? {})) p.set(k, v);
  return `${base}?${p.toString()}`;
}

export function scheduleHref(view: ScheduleView, date?: string): string {
  return viewHref("/schedule", view, date);
}

const DAY_FMT = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const SHORT_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const WEEKDAY_FMT = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

/** "Tuesday, December 1, 2026" (a calendar day: formatted in UTC so it never shifts). */
export function fmtLongDay(day: string): string {
  return DAY_FMT.format(parseYmd(day));
}

/** "Tue 1" for a week column. */
export function fmtWeekday(day: string): string {
  return `${WEEKDAY_FMT.format(parseYmd(day))} ${Number(day.slice(8, 10))}`;
}

export function rangeTitle(view: ScheduleView, r: ScheduleRange): string {
  if (view === "month") return `${MONTH_NAMES[r.month!]} ${r.year}`;
  if (view === "day") return fmtLongDay(r.from);
  const endYear = r.to.slice(0, 4);
  return `${SHORT_FMT.format(parseYmd(r.from))} – ${SHORT_FMT.format(parseYmd(r.to))}, ${endYear}`;
}

// --- grouping ----------------------------------------------------------------

export interface ScheduleJob {
  id: string;
  type: "delivery" | "pickup";
  status: "unassigned" | "assigned" | "completed" | "cancelled";
  scheduled_date: string;
  route_order: number | null;
  driver_id: string | null;
  driver_name: string | null;
  booking_id: string;
  booking_status: string;
  size: string;
  address: string;
  customer_name: string;
}

export interface ScheduleDriver {
  id: string;
  full_name: string;
  active: boolean;
}

/** Deliveries and pickups per day. Cancelled jobs or bookings never count. */
/** The fields countsByDay reads (the admin ScheduleJob and the driver calendar's job both fit). */
export type CountableJob = Pick<ScheduleJob, "type" | "status" | "scheduled_date"> & { booking_status: string | null };

export function countsByDay(jobs: CountableJob[]): Map<string, { deliveries: number; pickups: number }> {
  const out = new Map<string, { deliveries: number; pickups: number }>();
  for (const j of jobs) {
    if (j.status === "cancelled" || j.booking_status === "cancelled") continue;
    const c = out.get(j.scheduled_date) ?? { deliveries: 0, pickups: 0 };
    if (j.type === "delivery") c.deliveries++;
    else c.pickups++;
    out.set(j.scheduled_date, c);
  }
  return out;
}

/** Stops in route order; unordered stops after, deliveries before pickups. */
export type RoutableJob = Pick<ScheduleJob, "id" | "type" | "route_order">;

export function byRoute(a: RoutableJob, b: RoutableJob): number {
  const ra = a.route_order ?? Number.MAX_SAFE_INTEGER;
  const rb = b.route_order ?? Number.MAX_SAFE_INTEGER;
  if (ra !== rb) return ra - rb;
  if (a.type !== b.type) return a.type === "delivery" ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface DriverLane {
  /** null = the Unassigned lane. */
  driverId: string | null;
  name: string;
  jobs: ScheduleJob[];
}

/**
 * One lane per active driver (alphabetical), plus any inactive driver who
 * still has a job in range, then Unassigned last (always present, so staff
 * see "nothing unassigned" rather than a missing lane). A job is unassigned
 * when it has no driver, whatever its status says.
 */
export function lanesFor(jobs: ScheduleJob[], drivers: ScheduleDriver[]): DriverLane[] {
  const live = jobs.filter((j) => j.status !== "cancelled" && j.booking_status !== "cancelled");
  const withJobs = new Set(live.map((j) => j.driver_id).filter((id): id is string => !!id));
  const known = new Map(drivers.map((d) => [d.id, d]));
  const lanes: DriverLane[] = drivers
    .filter((d) => d.active || withJobs.has(d.id))
    .sort((a, b) => a.full_name.localeCompare(b.full_name))
    .map((d) => ({ driverId: d.id, name: d.active ? d.full_name : `${d.full_name} (inactive)`, jobs: [] }));
  // A job whose driver isn't in the list (shouldn't happen) still gets a lane.
  for (const id of Array.from(withJobs)) {
    if (!known.has(id)) {
      const name = live.find((j) => j.driver_id === id)?.driver_name ?? "Driver";
      lanes.push({ driverId: id, name, jobs: [] });
    }
  }
  const unassigned: DriverLane = { driverId: null, name: "Unassigned", jobs: [] };
  for (const j of live) {
    (j.driver_id ? lanes.find((l) => l.driverId === j.driver_id)! : unassigned).jobs.push(j);
  }
  for (const l of lanes) l.jobs.sort(byRoute);
  unassigned.jobs.sort(byRoute);
  return [...lanes, unassigned];
}

// --- rentals on site -----------------------------------------------------------

export interface SiteRental {
  booking_id: string;
  size: string;
  address: string;
  customer_name: string;
  delivery_date: string;
  pickup_date: string | null;
  status: string;
}

const OUT_ON_SITE = new Set(["delivered", "active", "pickup_scheduled", "overdue"]);

/**
 * Rentals sitting at a customer's on `day`: after their delivery day and
 * before their pickup day (those two days already show as jobs). Never a
 * cancelled booking; never a returned one from today on (it's back). On
 * today, a unit still out past its pickup date (overdue, not yet collected)
 * counts too.
 */
export function onSiteOn(r: SiteRental, day: string, yardToday: string): boolean {
  if (r.status === "cancelled") return false;
  if (!(r.delivery_date < day)) return false;
  if (r.status === "returned" && day >= yardToday) return false;
  if (r.pickup_date === null || day < r.pickup_date) return true;
  return day === yardToday && r.pickup_date < day && OUT_ON_SITE.has(r.status);
}
