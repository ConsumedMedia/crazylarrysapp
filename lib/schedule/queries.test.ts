/**
 * Unit test — what /schedule asks the database for. The Supabase client is a
 * recorder; no database is touched.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type Call = [string, ...unknown[]];
const calls: Call[] = [];
let rows: unknown[] = [];
let staffOk = true;

function builder(): unknown {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "gte", "lte", "lt", "neq", "or", "order", "eq"]) {
    b[m] = (...args: unknown[]) => {
      calls.push([m, ...args]);
      return b;
    };
  }
  b.then = (res: (v: unknown) => unknown) => res({ data: rows, error: null });
  return b;
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    from: (t: string) => {
      calls.push(["from", t]);
      return builder();
    },
  }),
}));
vi.mock("@/lib/auth/requireStaff", () => ({
  requireStaff: async () => {
    if (!staffOk) throw new Error("NEXT_REDIRECT /login?denied=1");
    return { userId: "u", role: "staff" };
  },
}));

beforeEach(() => {
  calls.length = 0;
  rows = [];
  staffOk = true;
});

describe("listScheduleJobs", () => {
  it("asks for jobs in the inclusive range, leaving out cancelled jobs and cancelled bookings", async () => {
    const { listScheduleJobs } = await import("./queries");
    await listScheduleJobs("2026-11-29", "2027-01-09");
    expect(calls[0]).toEqual(["from", "jobs"]);
    expect(calls).toContainEqual(["gte", "scheduled_date", "2026-11-29"]);
    expect(calls).toContainEqual(["lte", "scheduled_date", "2027-01-09"]);
    expect(calls).toContainEqual(["neq", "status", "cancelled"]);
    expect(calls).toContainEqual(["neq", "bookings.status", "cancelled"]);
    const select = calls.find((c) => c[0] === "select")![1] as string;
    expect(select).toMatch(/bookings!inner/);
    expect(select).toMatch(/drivers \( full_name \)/);
  });

  it("maps a row, with no driver as null", async () => {
    rows = [
      {
        id: "j1",
        type: "pickup",
        status: "unassigned",
        scheduled_date: "2026-12-01",
        route_order: null,
        driver_id: null,
        booking_id: "b1",
        drivers: null,
        bookings: { size_requested: "15yd", delivery_address: "9 Elm", status: "active", customers: { full_name: "Lee" } },
      },
    ];
    const { listScheduleJobs } = await import("./queries");
    expect(await listScheduleJobs("2026-12-01", "2026-12-01")).toEqual([
      {
        id: "j1",
        type: "pickup",
        status: "unassigned",
        scheduled_date: "2026-12-01",
        route_order: null,
        driver_id: null,
        driver_name: null,
        booking_id: "b1",
        booking_status: "active",
        size: "15yd",
        address: "9 Elm",
        customer_name: "Lee",
      },
    ]);
  });

  it("refuses a bad or backwards range before touching the database", async () => {
    const { listScheduleJobs } = await import("./queries");
    await expect(listScheduleJobs("2026-12-02", "2026-12-01")).rejects.toThrow(RangeError);
    await expect(listScheduleJobs("2026-02-30", "2026-03-01")).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("checks staff before querying", async () => {
    staffOk = false;
    const { listScheduleJobs, listScheduleDrivers, listSiteRentalCandidates } = await import("./queries");
    await expect(listScheduleJobs("2026-12-01", "2026-12-01")).rejects.toThrow(/denied/);
    await expect(listScheduleDrivers()).rejects.toThrow(/denied/);
    await expect(listSiteRentalCandidates("2026-12-01")).rejects.toThrow(/denied/);
    expect(calls).toEqual([]);
  });
});

describe("listSiteRentalCandidates", () => {
  it("non-cancelled bookings delivered before the day, picked up after it, open-ended or overdue", async () => {
    const { listSiteRentalCandidates } = await import("./queries");
    await listSiteRentalCandidates("2026-12-03");
    expect(calls[0]).toEqual(["from", "bookings"]);
    expect(calls).toContainEqual(["neq", "status", "cancelled"]);
    expect(calls).toContainEqual(["lt", "delivery_date", "2026-12-03"]);
    expect(calls).toContainEqual(["or", "pickup_date.gt.2026-12-03,pickup_date.is.null,status.eq.overdue"]);
  });

  it("refuses a day that isn't a plain date (it is put into the or() filter)", async () => {
    const { listSiteRentalCandidates } = await import("./queries");
    await expect(listSiteRentalCandidates("2026-12-03,status.eq.cancelled")).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});
