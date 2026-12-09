/**
 * Unit test — the driver calendar's job shape, URL parsing and grouping.
 * Pure: no database, no clock.
 */
import { describe, it, expect } from "vitest";
import {
  calendarHref,
  calendarLanes,
  countable,
  dayJobs,
  parseCalendarView,
  parseWho,
  statusLabel,
  toCalendarJob,
  visibleJobs,
  type CalendarJob,
} from "./calendar-view";
import { countsByDay } from "@/lib/schedule/range";

const HIDDEN = {
  booking_id: "b-secret",
  booking_status: "confirmed",
  payment_status: "paid",
  customer_name: "Pat Secret",
  customer_company: "Secret Co",
  customer_phone: "+15555550100",
  customer_email: "pat@example.com",
  placement_notes: "Leave by Pat's garage",
  debris_type: "Pat's shingles",
};

const row = (over: Record<string, unknown> = {}) => ({
  job_id: "j1",
  job_type: "delivery",
  job_status: "assigned",
  scheduled_date: "2026-12-08",
  route_order: 2,
  driver_id: "d-amy",
  driver_name: "Amy Driver",
  is_mine: false,
  full_detail: false,
  size: "20yd",
  delivery_address: "10 Oak Ave",
  unit_number: "20-004",
  job_tags: ["heavy"],
  booking_id: null,
  booking_status: null,
  payment_status: null,
  customer_name: null,
  customer_company: null,
  customer_phone: null,
  customer_email: null,
  placement_notes: null,
  debris_type: null,
  ...over,
});

const job = (over: Partial<CalendarJob>): CalendarJob => ({ ...toCalendarJob(row()), ...over });

describe("toCalendarJob: hidden fields only with full detail", () => {
  it("a limited row keeps the shown fields and has no detail at all", () => {
    const j = toCalendarJob(row());
    expect(j).toEqual({
      id: "j1",
      type: "delivery",
      status: "assigned",
      scheduled_date: "2026-12-08",
      route_order: 2,
      driver_id: "d-amy",
      driver_name: "Amy Driver",
      is_mine: false,
      full_detail: false,
      size: "20yd",
      address: "10 Oak Ave",
      unit_number: "20-004",
      job_tags: ["heavy"],
      detail: null,
    });
  });

  it("drops hidden fields even if a limited row somehow carried them", () => {
    const j = toCalendarJob(row({ ...HIDDEN }));
    expect(j.detail).toBeNull();
    expect(JSON.stringify(j)).not.toMatch(/Pat|Secret|5555550100|example\.com|garage|shingles|b-secret|paid/);
  });

  it("a full-detail row carries every hidden field", () => {
    const j = toCalendarJob(row({ ...HIDDEN, full_detail: true, is_mine: true }));
    expect(j.is_mine).toBe(true);
    expect(j.detail).toEqual(HIDDEN);
  });

  it("an unassigned job without a unit or tags", () => {
    const j = toCalendarJob(row({ driver_id: null, driver_name: null, unit_number: null, job_tags: null, job_status: "unassigned", route_order: null }));
    expect([j.driver_id, j.driver_name, j.unit_number, j.job_tags, j.route_order]).toEqual([null, null, null, [], null]);
  });
});

describe("URL", () => {
  it("opens on week, all drivers", () => {
    expect(parseCalendarView(undefined)).toBe("week");
    expect(parseCalendarView("bogus")).toBe("week");
    expect(parseCalendarView("day")).toBe("day");
    expect(parseCalendarView("month")).toBe("month");
    expect(parseWho(undefined)).toBe("all");
    expect(parseWho("everyone")).toBe("all");
    expect(parseWho("mine")).toBe("mine");
  });

  it("keeps view, date and whose jobs in the URL", () => {
    expect(calendarHref("week", "2026-12-08", "all")).toBe("/driver/calendar?view=week&date=2026-12-08&who=all");
    expect(calendarHref("month", undefined, "mine")).toBe("/driver/calendar?view=month&who=mine");
  });
});

describe("whose jobs", () => {
  it("My jobs keeps only the signed-in driver's", () => {
    const jobs = [job({ id: "a", is_mine: true }), job({ id: "b" }), job({ id: "c", driver_id: null, driver_name: null })];
    expect(visibleJobs(jobs, "mine").map((j) => j.id)).toEqual(["a"]);
    expect(visibleJobs(jobs, "all").map((j) => j.id)).toEqual(["a", "b", "c"]);
  });
});

describe("lanes", () => {
  const jobs = [
    job({ id: "z2", driver_id: "d-zed", driver_name: "Zed", route_order: 2 }),
    job({ id: "z1", driver_id: "d-zed", driver_name: "Zed", route_order: 1 }),
    job({ id: "u1", driver_id: null, driver_name: null, route_order: null }),
    job({ id: "m1", driver_id: "d-me", driver_name: "Yolanda", is_mine: true, full_detail: true, route_order: null, type: "pickup" }),
    job({ id: "m0", driver_id: "d-me", driver_name: "Yolanda", is_mine: true, full_detail: true, route_order: 1 }),
    job({ id: "a1", driver_id: "d-amy", driver_name: "Amy", route_order: 1 }),
  ];

  it("own lane first, then others by name, Unassigned last; stops in route order", () => {
    const lanes = calendarLanes(jobs);
    expect(lanes.map((l) => [l.name, l.mine, l.jobs.map((j) => j.id)])).toEqual([
      ["Yolanda", true, ["m0", "m1"]],
      ["Amy", false, ["a1"]],
      ["Zed", false, ["z1", "z2"]],
      ["Unassigned", false, ["u1"]],
    ]);
  });

  it("the Unassigned lane is there even when empty", () => {
    expect(calendarLanes([]).map((l) => l.name)).toEqual(["Unassigned"]);
  });

  it("a week column lists one day only, own jobs first", () => {
    const week = [...jobs, job({ id: "other-day", scheduled_date: "2026-12-09", driver_id: "d-amy", driver_name: "Amy" })];
    expect(dayJobs(week, "2026-12-08").map((j) => j.id)).toEqual(["m0", "m1", "a1", "z1", "z2", "u1"]);
    expect(dayJobs(week, "2026-12-09").map((j) => j.id)).toEqual(["other-day"]);
  });
});

describe("counts and labels", () => {
  it("counts deliveries and pickups per day through the shared countsByDay", () => {
    const c = countsByDay(countable([job({ id: "1" }), job({ id: "2", type: "pickup" }), job({ id: "3", scheduled_date: "2026-12-09" })]));
    expect(c.get("2026-12-08")).toEqual({ deliveries: 1, pickups: 1 });
    expect(c.get("2026-12-09")).toEqual({ deliveries: 1, pickups: 0 });
  });

  it("status words", () => {
    expect([statusLabel("assigned"), statusLabel("unassigned"), statusLabel("completed")]).toEqual(["Assigned", "Unassigned", "Done"]);
  });
});
