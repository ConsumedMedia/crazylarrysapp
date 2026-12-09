/**
 * Unit test — what the driver calendar asks the database for. The Supabase
 * client is a recorder; no database is touched.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: Array<[string, unknown]> = [];
let result: { data: unknown; error: { code?: string; message: string } | null } = { data: [], error: null };
let driverOk = true;

vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    rpc: async (fn: string, args: unknown) => {
      calls.push([fn, args]);
      return result;
    },
  }),
}));
const requireDriver = vi.fn(async () => {
  if (!driverOk) throw new Error("NEXT_REDIRECT /login?denied=1");
  return { userId: "p", driverId: "d", fullName: "Driver", active: true };
});
vi.mock("@/lib/auth/requireDriver", () => ({ requireDriver: () => requireDriver() }));

beforeEach(() => {
  calls.length = 0;
  result = { data: [], error: null };
  driverOk = true;
  requireDriver.mockClear();
});

describe("listCalendarJobs", () => {
  it("calls driver_calendar_jobs with the inclusive range on the driver's own session", async () => {
    const { listCalendarJobs } = await import("./calendar");
    await listCalendarJobs("2026-11-29", "2027-01-09");
    expect(requireDriver).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([["driver_calendar_jobs", { p_from: "2026-11-29", p_to: "2027-01-09" }]]);
  });

  it("allows exactly 42 days (the month grid) and refuses 43 before asking the database", async () => {
    const { listCalendarJobs } = await import("./calendar");
    await listCalendarJobs("2026-11-29", "2027-01-09");
    await expect(listCalendarJobs("2026-11-29", "2027-01-10")).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(1);
  });

  it("refuses bad or reversed dates before asking the database", async () => {
    const { listCalendarJobs } = await import("./calendar");
    await expect(listCalendarJobs("2026-02-31", "2026-03-01")).rejects.toThrow(RangeError);
    await expect(listCalendarJobs("2026-03-02", "2026-03-01")).rejects.toThrow(RangeError);
    await expect(listCalendarJobs("2026-03-01'; drop", "2026-03-01")).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it("no driver session: redirected before any database call", async () => {
    driverOk = false;
    const { listCalendarJobs } = await import("./calendar");
    await expect(listCalendarJobs("2026-12-06", "2026-12-12")).rejects.toThrow(/NEXT_REDIRECT/);
    expect(calls).toHaveLength(0);
  });

  it("an inactive driver (42501) comes back as refused, with no jobs", async () => {
    result = { data: null, error: { code: "42501", message: "Active driver or staff access required" } };
    const { listCalendarJobs } = await import("./calendar");
    expect(await listCalendarJobs("2026-12-06", "2026-12-12")).toEqual({ refused: true, jobs: [] });
  });

  it("any other error is thrown", async () => {
    result = { data: null, error: { code: "22023", message: "Bad date range" } };
    const { listCalendarJobs } = await import("./calendar");
    await expect(listCalendarJobs("2026-12-06", "2026-12-12")).rejects.toThrow(/listCalendarJobs: Bad date range/);
  });

  it("maps rows, dropping hidden fields on a limited row", async () => {
    result = {
      data: [
        { job_id: "j1", job_type: "pickup", job_status: "assigned", scheduled_date: "2026-12-08", route_order: 1, driver_id: "d2", driver_name: "Amy", is_mine: false, full_detail: false, size: "15yd", delivery_address: "5 Pine Rd", unit_number: "15-002", job_tags: [], customer_name: "Should Not Appear" },
      ],
      error: null,
    };
    const { listCalendarJobs } = await import("./calendar");
    const r = await listCalendarJobs("2026-12-06", "2026-12-12");
    expect(r.refused).toBe(false);
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]).toMatchObject({ id: "j1", type: "pickup", address: "5 Pine Rd", unit_number: "15-002", detail: null });
    expect(JSON.stringify(r.jobs)).not.toContain("Should Not Appear");
  });
});
