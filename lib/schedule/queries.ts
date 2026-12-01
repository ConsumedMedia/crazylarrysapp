import "server-only";
import { createClient } from "@/lib/supabase/server";
import { requireStaff } from "@/lib/auth/requireStaff";
import { validYmd, type ScheduleDriver, type ScheduleJob, type SiteRental } from "./range";

/**
 * Reads for /schedule, on the staff member's own session (RLS: "jobs: staff
 * full access" and the matching bookings/customers/drivers policies). Each
 * call checks staff first, like lib/dispatch/queries.ts.
 */

const JOB_SELECT = `
  id, type, status, scheduled_date, route_order, driver_id, booking_id,
  drivers ( full_name ),
  bookings!inner (
    size_requested, delivery_address, status,
    customers!inner ( full_name )
  )
`;

function mapJob(r: Record<string, unknown>): ScheduleJob {
  const b = r.bookings as Record<string, unknown>;
  const c = b.customers as Record<string, unknown>;
  const d = r.drivers as { full_name?: string } | null;
  return {
    id: r.id as string,
    type: r.type as ScheduleJob["type"],
    status: r.status as ScheduleJob["status"],
    scheduled_date: r.scheduled_date as string,
    route_order: (r.route_order as number | null) ?? null,
    driver_id: (r.driver_id as string | null) ?? null,
    driver_name: d?.full_name ?? null,
    booking_id: r.booking_id as string,
    booking_status: b.status as string,
    size: b.size_requested as string,
    address: b.delivery_address as string,
    customer_name: c.full_name as string,
  };
}

function checkedRange(from: string, to: string): [string, string] {
  const f = validYmd(from);
  const t = validYmd(to);
  if (!f || !t || f > t) throw new RangeError(`schedule range: bad dates ${from}..${to}`);
  return [f, t];
}

/** Delivery and pickup jobs scheduled from..to (inclusive). Cancelled jobs and jobs on cancelled bookings are left out. */
export async function listScheduleJobs(from: string, to: string): Promise<ScheduleJob[]> {
  const [f, t] = checkedRange(from, to);
  await requireStaff();
  const supabase = createClient();
  const { data, error } = await supabase
    .from("jobs")
    .select(JOB_SELECT)
    .gte("scheduled_date", f)
    .lte("scheduled_date", t)
    .neq("status", "cancelled")
    .neq("bookings.status", "cancelled")
    .order("scheduled_date", { ascending: true })
    .order("route_order", { ascending: true, nullsFirst: false });
  if (error) throw new Error(`listScheduleJobs: ${error.message}`);
  return (data ?? []).map((r) => mapJob(r as Record<string, unknown>));
}

/** Every driver, active or not (the lanes decide who shows). */
export async function listScheduleDrivers(): Promise<ScheduleDriver[]> {
  await requireStaff();
  const supabase = createClient();
  const { data, error } = await supabase.from("drivers").select("id, full_name, active").order("full_name", { ascending: true });
  if (error) throw new Error(`listScheduleDrivers: ${error.message}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: r.id as string,
    full_name: r.full_name as string,
    active: r.active !== false,
  }));
}

/**
 * Bookings that could be on site on `day`: delivered before it, and picked
 * up after it, open-ended, or overdue. onSiteOn() (lib/schedule/range.ts)
 * makes the final call.
 */
export async function listSiteRentalCandidates(day: string): Promise<SiteRental[]> {
  const [d] = checkedRange(day, day);
  await requireStaff();
  const supabase = createClient();
  const { data, error } = await supabase
    .from("bookings")
    .select("id, size_requested, delivery_address, delivery_date, pickup_date, status, customers!inner ( full_name )")
    .neq("status", "cancelled")
    .lt("delivery_date", d)
    .or(`pickup_date.gt.${d},pickup_date.is.null,status.eq.overdue`)
    .order("delivery_date", { ascending: true });
  if (error) throw new Error(`listSiteRentalCandidates: ${error.message}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    booking_id: r.id as string,
    size: r.size_requested as string,
    address: r.delivery_address as string,
    customer_name: (r.customers as { full_name: string }).full_name,
    delivery_date: r.delivery_date as string,
    pickup_date: (r.pickup_date as string | null) ?? null,
    status: r.status as string,
  }));
}
