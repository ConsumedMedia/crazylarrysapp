/**
 * Unit test — /schedule range maths and grouping. Pure: no database, no clock
 * except the faked yard clock in the "today" block.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  parseView,
  validYmd,
  parseAnchor,
  weekStart,
  rangeFor,
  shiftAnchor,
  scheduleHref,
  viewHref,
  rangeTitle,
  fmtLongDay,
  fmtWeekday,
  countsByDay,
  lanesFor,
  onSiteOn,
  type ScheduleJob,
  type SiteRental,
} from "./range";
import { yardToday } from "@/lib/time/yard";

afterEach(() => vi.useRealTimers());

const job = (over: Partial<ScheduleJob>): ScheduleJob => ({
  id: "j",
  type: "delivery",
  status: "assigned",
  scheduled_date: "2026-12-01",
  route_order: null,
  driver_id: null,
  driver_name: null,
  booking_id: "b",
  booking_status: "confirmed",
  size: "20yd",
  address: "1 Main St",
  customer_name: "Pat",
  ...over,
});

describe("view and anchor from the URL", () => {
  it("view defaults to month; only day and week are accepted otherwise", () => {
    expect(parseView(undefined)).toBe("month");
    expect(parseView("week")).toBe("week");
    expect(parseView("day")).toBe("day");
    expect(parseView("year")).toBe("month");
  });

  it("a date that isn't a real calendar day falls back to the yard's today", () => {
    expect(validYmd("2026-02-28")).toBe("2026-02-28");
    expect(validYmd("2026-02-29")).toBeNull();
    expect(validYmd("2028-02-29")).toBe("2028-02-29");
    expect(validYmd("2026-13-01")).toBeNull();
    expect(validYmd("2026-1-01")).toBeNull();
    expect(validYmd("2026-12-01'),drop")).toBeNull();
    expect(parseAnchor("2026-02-31", "2026-12-01")).toBe("2026-12-01");
    expect(parseAnchor(undefined, "2026-12-01")).toBe("2026-12-01");
    expect(parseAnchor("2027-01-15", "2026-12-01")).toBe("2027-01-15");
  });

  it("with no date, the anchor is the yard's today, not UTC's (9:30 PM EST on Nov 30 is still Nov 30)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T02:30:00.000Z"));
    expect(new Date().toISOString().slice(0, 10)).toBe("2026-12-01"); // UTC has rolled over
    expect(parseAnchor(undefined, yardToday())).toBe("2026-11-30");
    expect(rangeFor("day", parseAnchor(undefined, yardToday())).days).toEqual(["2026-11-30"]);
  });
});

describe("month edges", () => {
  it("December 2026: 42 Sunday-first cells from Nov 29 to Jan 9, in-month flags right", () => {
    const r = rangeFor("month", "2026-12-15");
    expect(r.from).toBe("2026-11-29");
    expect(r.to).toBe("2027-01-09");
    expect(r.days).toHaveLength(42);
    expect(r.cells!.filter((c) => c.inMonth).map((c) => c.date)[0]).toBe("2026-12-01");
    expect(r.cells!.filter((c) => c.inMonth)).toHaveLength(31);
    expect(rangeTitle("month", r)).toBe("December 2026");
  });

  it("a leap February: 29 in-month days", () => {
    const r = rangeFor("month", "2028-02-10");
    expect(r.cells!.filter((c) => c.inMonth).map((c) => c.date).at(-1)).toBe("2028-02-29");
  });

  it("next/previous month from the 31st lands on the 1st, never skipping a month", () => {
    expect(shiftAnchor("month", "2027-01-31", 1)).toBe("2027-02-01");
    expect(shiftAnchor("month", "2026-03-31", -1)).toBe("2026-02-01");
    expect(shiftAnchor("month", "2026-12-20", 1)).toBe("2027-01-01");
    expect(shiftAnchor("month", "2027-01-05", -1)).toBe("2026-12-01");
  });

  it("every month grid of 2026-2028 spans exactly 42 days (the driver calendar's database limit)", () => {
    for (let y = 2026; y <= 2028; y++) {
      for (let m = 1; m <= 12; m++) {
        const r = rangeFor("month", `${y}-${String(m).padStart(2, "0")}-15`);
        const span = (Date.UTC(+r.to.slice(0, 4), +r.to.slice(5, 7) - 1, +r.to.slice(8, 10)) - Date.UTC(+r.from.slice(0, 4), +r.from.slice(5, 7) - 1, +r.from.slice(8, 10))) / 86_400_000 + 1;
        expect(span, `${y}-${m}`).toBe(42);
      }
    }
  });

  it("the month grid holds the right month for every anchor of the year (no UTC drift)", () => {
    for (let m = 0; m < 12; m++) {
      const anchor = `2026-${String(m + 1).padStart(2, "0")}-01`;
      expect(rangeFor("month", anchor).month).toBe(m);
    }
  });
});

describe("week edges", () => {
  it("weeks start on Sunday; a Sunday is its own start", () => {
    expect(weekStart("2026-12-01")).toBe("2026-11-29"); // Tue
    expect(weekStart("2026-11-29")).toBe("2026-11-29"); // Sun
    expect(weekStart("2026-12-05")).toBe("2026-11-29"); // Sat
  });

  it("a week across the year end", () => {
    const r = rangeFor("week", "2027-01-01");
    expect(r.days).toEqual(["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(rangeTitle("week", r)).toBe("Dec 27 – Jan 2, 2027");
  });

  it("the week daylight saving ends (Sun Nov 1, 2026) is seven distinct days, Sunday to Saturday", () => {
    const r = rangeFor("week", "2026-11-04");
    expect(r.days).toEqual(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"]);
    expect(new Set(r.days).size).toBe(7);
    expect(shiftAnchor("week", "2026-11-04", -1)).toBe("2026-10-28");
    expect(rangeFor("week", shiftAnchor("week", "2026-11-04", -1)).to).toBe("2026-10-31");
  });

  it("the week daylight saving starts (Sun Mar 8, 2026) is seven distinct days", () => {
    const r = rangeFor("week", "2026-03-08");
    expect(r.from).toBe("2026-03-08");
    expect(r.to).toBe("2026-03-14");
    expect(new Set(r.days).size).toBe(7);
  });

  it("the 2027 daylight saving weeks (Sun Mar 14 and Sun Nov 7) are seven distinct days, and stepping across them lands a week away", () => {
    const spring = rangeFor("week", "2027-03-17");
    expect(spring.days).toEqual(["2027-03-14", "2027-03-15", "2027-03-16", "2027-03-17", "2027-03-18", "2027-03-19", "2027-03-20"]);
    const fall = rangeFor("week", "2027-11-07");
    expect(fall.days).toEqual(["2027-11-07", "2027-11-08", "2027-11-09", "2027-11-10", "2027-11-11", "2027-11-12", "2027-11-13"]);
    expect(shiftAnchor("week", "2027-03-10", 1)).toBe("2027-03-17");
    expect(shiftAnchor("week", "2027-11-10", -1)).toBe("2027-11-03");
    expect(rangeFor("week", shiftAnchor("week", "2027-11-07", -1)).days).toEqual(["2027-10-31", "2027-11-01", "2027-11-02", "2027-11-03", "2027-11-04", "2027-11-05", "2027-11-06"]);
  });

  it("a week across a month end", () => {
    expect(rangeFor("week", "2027-03-01").days).toEqual(["2027-02-28", "2027-03-01", "2027-03-02", "2027-03-03", "2027-03-04", "2027-03-05", "2027-03-06"]);
  });

  it("the yard's today during the fall-back hour is still Nov 1 and its week is Nov 1-7", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T05:30:00.000Z")); // 1:30 AM EDT/EST (the repeated hour)
    expect(yardToday()).toBe("2026-11-01");
    expect(rangeFor("week", yardToday()).from).toBe("2026-11-01");
    vi.setSystemTime(new Date("2026-11-01T03:30:00.000Z")); // 11:30 PM EDT Oct 31
    expect(rangeFor("week", yardToday()).from).toBe("2026-10-25");
  });

  it("day steps cross months and years", () => {
    expect(shiftAnchor("day", "2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftAnchor("day", "2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftAnchor("week", "2026-12-29", 1)).toBe("2027-01-05");
  });
});

describe("links and labels", () => {
  it("keeps the view and date in the URL", () => {
    expect(scheduleHref("day", "2026-12-01")).toBe("/schedule?view=day&date=2026-12-01");
    expect(scheduleHref("month")).toBe("/schedule?view=month");
  });

  it("viewHref: any base, view then date then extra parameters", () => {
    expect(viewHref("/driver/calendar", "week", "2026-12-08", { who: "mine" })).toBe("/driver/calendar?view=week&date=2026-12-08&who=mine");
    expect(viewHref("/driver/calendar", "day", undefined, { who: "all" })).toBe("/driver/calendar?view=day&who=all");
  });

  it("formats a calendar day without shifting it", () => {
    expect(fmtLongDay("2026-12-01")).toBe("Tuesday, December 1, 2026");
    expect(fmtWeekday("2026-11-01")).toBe("Sun 1");
    expect(fmtWeekday("2026-12-31")).toBe("Thu 31");
  });
});

describe("counts per day", () => {
  it("counts deliveries and pickups per day and never a cancelled job or booking", () => {
    const c = countsByDay([
      job({ id: "1" }),
      job({ id: "2", type: "pickup" }),
      job({ id: "3", type: "pickup" }),
      job({ id: "4", status: "cancelled" }),
      job({ id: "5", booking_status: "cancelled" }),
      job({ id: "6", scheduled_date: "2026-12-02" }),
    ]);
    expect(c.get("2026-12-01")).toEqual({ deliveries: 1, pickups: 2 });
    expect(c.get("2026-12-02")).toEqual({ deliveries: 1, pickups: 0 });
    expect(c.get("2026-12-03")).toBeUndefined();
  });
});

describe("driver lanes", () => {
  const drivers = [
    { id: "d2", full_name: "Zed", active: true },
    { id: "d1", full_name: "Amy", active: true },
    { id: "d3", full_name: "Old", active: false },
    { id: "d4", full_name: "Gone", active: false },
  ];

  it("active drivers alphabetically, an inactive driver only when they have a job, Unassigned last", () => {
    const lanes = lanesFor([job({ id: "x", driver_id: "d3" })], drivers);
    expect(lanes.map((l) => l.name)).toEqual(["Amy", "Old (inactive)", "Zed", "Unassigned"]);
  });

  it("jobs without a driver go to Unassigned, whatever their status; cancelled ones go nowhere", () => {
    const lanes = lanesFor(
      [
        job({ id: "a", driver_id: null, status: "unassigned" }),
        job({ id: "b", driver_id: null, status: "assigned" }),
        job({ id: "c", driver_id: "d1" }),
        job({ id: "d", driver_id: "d1", status: "cancelled" }),
        job({ id: "e", driver_id: null, booking_status: "cancelled" }),
      ],
      drivers,
    );
    expect(lanes.find((l) => l.name === "Unassigned")!.jobs.map((j) => j.id)).toEqual(["a", "b"]);
    expect(lanes.find((l) => l.name === "Amy")!.jobs.map((j) => j.id)).toEqual(["c"]);
  });

  it("a job with a driver stays in that driver's lane even if its status still says unassigned", () => {
    const lanes = lanesFor([job({ id: "s", driver_id: "d1", status: "unassigned" })], drivers);
    expect(lanes.find((l) => l.name === "Amy")!.jobs.map((j) => j.id)).toEqual(["s"]);
    expect(lanes.find((l) => l.name === "Unassigned")!.jobs).toEqual([]);
  });

  it("stops in route order, unordered after, deliveries before pickups", () => {
    const lanes = lanesFor(
      [
        job({ id: "p", driver_id: "d1", type: "pickup" }),
        job({ id: "s2", driver_id: "d1", route_order: 2 }),
        job({ id: "dv", driver_id: "d1" }),
        job({ id: "s1", driver_id: "d1", route_order: 1, type: "pickup" }),
      ],
      drivers,
    );
    expect(lanes[0].jobs.map((j) => j.id)).toEqual(["s1", "s2", "dv", "p"]);
  });

  it("a job whose driver isn't in the list still gets a lane, by the joined name", () => {
    const lanes = lanesFor([job({ id: "q", driver_id: "d9", driver_name: "New Hire" })], drivers);
    expect(lanes.map((l) => l.name)).toEqual(["Amy", "Zed", "New Hire", "Unassigned"]);
    expect(lanes[2].jobs.map((j) => j.id)).toEqual(["q"]);
  });
});

describe("rentals on site", () => {
  const r = (over: Partial<SiteRental>): SiteRental => ({
    booking_id: "b",
    size: "20yd",
    address: "1 Main",
    customer_name: "Pat",
    delivery_date: "2026-12-01",
    pickup_date: "2026-12-06",
    status: "delivered",
    ...over,
  });
  const today = "2026-12-03";

  it("only strictly between delivery and pickup days (those days show as jobs)", () => {
    expect(onSiteOn(r({}), "2026-12-01", today)).toBe(false);
    expect(onSiteOn(r({}), "2026-12-02", today)).toBe(true);
    expect(onSiteOn(r({}), "2026-12-05", today)).toBe(true);
    expect(onSiteOn(r({}), "2026-12-06", today)).toBe(false);
  });

  it("never cancelled; a returned unit isn't on site from today on", () => {
    expect(onSiteOn(r({ status: "cancelled" }), "2026-12-02", today)).toBe(false);
    expect(onSiteOn(r({ status: "returned" }), "2026-12-02", today)).toBe(true);
    expect(onSiteOn(r({ status: "returned" }), "2026-12-04", today)).toBe(false);
  });

  it("open-ended rentals stay on site; an overdue unit past its pickup date shows on today only", () => {
    expect(onSiteOn(r({ pickup_date: null }), "2026-12-20", today)).toBe(true);
    const overdue = r({ pickup_date: "2026-12-02", status: "overdue" });
    expect(onSiteOn(overdue, today, today)).toBe(true);
    expect(onSiteOn(overdue, "2026-12-04", today)).toBe(false);
    expect(onSiteOn(r({ pickup_date: "2026-12-02", status: "returned" }), today, today)).toBe(false);
  });
});
