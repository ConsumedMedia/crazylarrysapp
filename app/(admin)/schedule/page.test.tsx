/**
 * Unit test — renders /schedule to HTML with auth, blocks and the schedule
 * queries mocked. No database. The yard clock is fixed at Tue Dec 1, 2026,
 * 12:00 PM EST.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { formHooksMock } from "@/test/form-hooks";
import type { ScheduleJob, SiteRental } from "@/lib/schedule/range";

vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));
vi.mock("./actions", () => ({ createBlockAction: vi.fn(), deleteBlockAction: vi.fn() }));

let staffOk = true;
vi.mock("@/lib/auth/requireStaff", () => ({
  requireStaff: async () => {
    if (!staffOk) throw new Error("NEXT_REDIRECT /login?denied=1");
    return { userId: "staff-1", role: "staff" };
  },
}));

const BLOCKS = [
  {
    id: "blk1",
    size: null,
    start_date: "2026-12-24",
    end_date: "2026-12-25",
    start_time: null,
    end_time: null,
    reason: "Christmas",
    created_by: null,
    created_at: "2026-11-01T00:00:00Z",
  },
  {
    id: "blk2",
    size: "20yd",
    start_date: "2026-12-03",
    end_date: "2026-12-03",
    start_time: "08:00:00",
    end_time: "10:00:00",
    reason: null,
    created_by: null,
    created_at: "2026-11-01T00:00:00Z",
  },
];
const listBlocks = vi.fn<(...a: unknown[]) => Promise<typeof BLOCKS>>(async () => BLOCKS);
vi.mock("@/lib/availability/blocks", () => ({ listBlocks: (...a: unknown[]) => listBlocks(...a) }));

const j = (over: Partial<ScheduleJob>): ScheduleJob => ({
  id: "j",
  type: "delivery",
  status: "assigned",
  scheduled_date: "2026-12-03",
  route_order: null,
  driver_id: null,
  driver_name: null,
  booking_id: "b",
  booking_status: "confirmed",
  size: "20yd",
  address: "1 Main St",
  customer_name: "Pat Example",
  ...over,
});

let JOBS: ScheduleJob[] = [];
let SITE: SiteRental[] = [];
const listScheduleJobs = vi.fn<(...a: unknown[]) => Promise<ScheduleJob[]>>(async () => JOBS);
const listScheduleDrivers = vi.fn(async () => [
  { id: "d-zed", full_name: "Zed Driver", active: true },
  { id: "d-amy", full_name: "Amy Driver", active: true },
]);
const listSiteRentalCandidates = vi.fn<(...a: unknown[]) => Promise<SiteRental[]>>(async () => SITE);
vi.mock("@/lib/schedule/queries", () => ({
  listScheduleJobs: (...a: unknown[]) => listScheduleJobs(...a),
  listScheduleDrivers: () => listScheduleDrivers(),
  listSiteRentalCandidates: (...a: unknown[]) => listSiteRentalCandidates(...a),
}));

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T17:00:00.000Z"));
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  staffOk = true;
  SITE = [];
  JOBS = [
    j({ id: "d1", booking_id: "b1", driver_id: "d-amy", driver_name: "Amy Driver", route_order: 1, address: "10 Oak Ave" }),
    j({ id: "d2", booking_id: "b2", address: "22 Elm St" }), // unassigned delivery
    j({ id: "p1", booking_id: "b3", type: "pickup", driver_id: "d-amy", driver_name: "Amy Driver", size: "15yd", address: "5 Pine Rd" }),
    j({ id: "x1", booking_id: "bx", status: "cancelled", address: "99 Cancelled Job Ln" }),
    j({ id: "x2", booking_id: "by", booking_status: "cancelled", address: "98 Cancelled Booking Ln" }),
    j({ id: "d3", booking_id: "b4", scheduled_date: "2026-12-10", driver_id: "d-zed", driver_name: "Zed Driver", address: "7 Birch Ct" }),
  ];
  listScheduleJobs.mockClear();
  listScheduleDrivers.mockClear();
  listSiteRentalCandidates.mockClear();
  listBlocks.mockClear();
});

async function render(sp: { view?: string; date?: string }) {
  const { default: Page } = await import("./page");
  return renderToStaticMarkup(await Page({ searchParams: sp }));
}

/** Every <a> opening tag's attributes, whatever order React writes them in. */
function links(html: string): Array<Record<string, string>> {
  return Array.from(html.matchAll(/<a\s([^>]*)>/g)).map((m) =>
    Object.fromEntries(Array.from(m[1].matchAll(/([\w-]+)="([^"]*)"/g)).map((a) => [a[1], a[2].replace(/&amp;/g, "&")])),
  );
}
const hrefFor = (html: string, ariaLabel: string) => links(html).find((a) => a["aria-label"] === ariaLabel)?.href;

/** The HTML of the month cell for `day`. */
function cell(html: string, day: string): string {
  const m = html.match(new RegExp(`<a[^>]*data-day="${day}"[^>]*>([\\s\\S]*?)</a>`));
  expect(m, `cell ${day}`).not.toBeNull();
  return m![0];
}

/** The HTML of a lane (day view section or week row) named `name`. */
function lane(html: string, name: string, tag: "section" | "tr"): string {
  const m = html.match(new RegExp(`<${tag}[^>]*data-lane="${name}"[^>]*>([\\s\\S]*?)</${tag}>`));
  expect(m, `lane ${name}`).not.toBeNull();
  return m![0];
}

describe("/schedule month view", () => {
  it("loads the whole 6-week grid around the yard's month", async () => {
    await render({});
    expect(listScheduleJobs).toHaveBeenCalledWith("2026-11-29", "2027-01-09");
    expect(listBlocks).toHaveBeenCalledWith("2026-11-29", "2027-01-09");
    expect(listSiteRentalCandidates).not.toHaveBeenCalled();
  });

  it("shows real delivery and pickup counts per cell; cancelled jobs and bookings aren't counted", async () => {
    const html = await render({ view: "month", date: "2026-12-15" });
    const dec3 = cell(html, "2026-12-03");
    expect(dec3).toContain("2 deliveries");
    expect(dec3).toContain("1 pickup");
    expect(dec3).not.toContain("0 deliveries");
    expect(cell(html, "2026-12-10")).toContain("1 delivery<");
    expect(html).not.toContain("Cancelled");
  });

  it("an empty day says 0 deliveries; a cell from the next month doesn't", async () => {
    const html = await render({ view: "month", date: "2026-12-15" });
    expect(cell(html, "2026-12-04")).toContain("0 deliveries");
    expect(cell(html, "2027-01-02")).not.toContain("deliveries");
  });

  it("every cell opens that day's breakdown", async () => {
    const html = await render({ view: "month", date: "2026-12-15" });
    expect(cell(html, "2026-12-03")).toContain('href="/schedule?view=day&amp;date=2026-12-03"');
    expect(cell(html, "2026-11-29")).toContain('href="/schedule?view=day&amp;date=2026-11-29"');
  });

  it("calendar blocks show in their cells exactly as before", async () => {
    const html = await render({ view: "month", date: "2026-12-15" });
    expect(cell(html, "2026-12-24")).toMatch(/title="Christmas"[^>]*>Closed<\/span>/);
    expect(cell(html, "2026-12-25")).toContain(">Closed</span>");
    expect(cell(html, "2026-12-03")).toContain(">8:00 AM–10:00 AM</span>");
    // A blocked day with no jobs doesn't also say 0 deliveries (as before).
    expect(cell(html, "2026-12-24")).not.toContain("0 deliveries");
  });

  it("previous / today / next keep the view, and the title is the month", async () => {
    const html = await render({ view: "month", date: "2026-12-31" });
    expect(hrefFor(html, "Previous month")).toBe("/schedule?view=month&date=2026-11-01");
    expect(hrefFor(html, "Next month")).toBe("/schedule?view=month&date=2027-01-01");
    expect(links(html).some((a) => a.href === "/schedule?view=month")).toBe(true); // Today
    expect(links(html).filter((a) => a.href === "/schedule?view=week&date=2026-12-31")).toHaveLength(1); // the Week tab keeps the date
    expect(html).toMatch(/data-range-title="">December 2026</);
    expect(html).toMatch(/aria-current="page"[^>]*>Month</);
  });

  it("an impossible date falls back to the yard's today", async () => {
    const html = await render({ view: "month", date: "2026-02-31" });
    expect(html).toMatch(/data-range-title="">December 2026</);
  });
});

describe("/schedule day view", () => {
  it("groups the day's jobs by driver, one column each, Unassigned separately", async () => {
    const html = await render({ view: "day", date: "2026-12-03" });
    expect(listScheduleJobs).toHaveBeenCalledWith("2026-12-03", "2026-12-03");
    const names = Array.from(html.matchAll(/<section[^>]*data-lane="([^"]+)"/g)).map((m) => m[1]);
    expect(names).toEqual(["Amy Driver", "Zed Driver", "Unassigned"]);
    const amy = lane(html, "Amy Driver", "section");
    expect(amy).toContain("10 Oak Ave");
    expect(amy).toContain("5 Pine Rd");
    expect(amy).toContain("2 jobs");
    const un = lane(html, "Unassigned", "section");
    expect(un).toContain("22 Elm St");
    expect(un).not.toContain("10 Oak Ave");
    expect(lane(html, "Zed Driver", "section")).toContain("No jobs");
  });

  it("each job links to its booking and shows time, size, type and address", async () => {
    const html = await render({ view: "day", date: "2026-12-03" });
    const card = html.match(/<a[^>]*data-job-id="d1"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(card).toContain('href="/bookings/b1"');
    expect(card).toContain("Delivery");
    expect(card).toContain("20 yd");
    expect(card).toContain("Stop 1");
    expect(card).toContain("10 Oak Ave");
    expect(card).toContain("Pat Example");
    const pickup = html.match(/<a[^>]*data-job-id="p1"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(pickup).toContain("Pickup");
    expect(pickup).toContain("15 yd");
    expect(pickup).toContain("No set time");
  });

  it("cancelled jobs and jobs on cancelled bookings are left out", async () => {
    const html = await render({ view: "day", date: "2026-12-03" });
    expect(html).not.toContain("Cancelled Job");
    expect(html).not.toContain("Cancelled Booking");
    expect(html).not.toContain('data-job-id="x1"');
    expect(html).not.toContain('data-job-id="x2"');
  });

  it("rentals on site show as a quieter line, using the yard's today", async () => {
    SITE = [
      { booking_id: "s1", size: "10yd", address: "3 Site St", customer_name: "On Site", delivery_date: "2026-11-30", pickup_date: "2026-12-05", status: "delivered" },
      { booking_id: "s2", size: "20yd", address: "4 Late Ln", customer_name: "Late", delivery_date: "2026-11-20", pickup_date: "2026-11-28", status: "overdue" },
      { booking_id: "s3", size: "20yd", address: "5 Gone Rd", customer_name: "Back", delivery_date: "2026-11-25", pickup_date: "2026-12-04", status: "returned" },
    ];
    const html = await render({ view: "day" }); // today, Dec 1
    expect(listSiteRentalCandidates).toHaveBeenCalledWith("2026-12-01");
    const site = html.match(/<section[^>]*data-on-site=""[^>]*>[\s\S]*?<\/section>/)![0];
    expect(site).toContain("Rentals on site · 2");
    expect(site).toContain('href="/bookings/s1"');
    expect(site).toContain("4 Late Ln");
    expect(site).toContain("overdue");
    expect(site).not.toContain("5 Gone Rd");
  });

  it("an empty day: every lane says so, no on-site line", async () => {
    JOBS = [];
    const html = await render({ view: "day", date: "2026-12-04" });
    expect(lane(html, "Amy Driver", "section")).toContain("No jobs");
    expect(lane(html, "Unassigned", "section")).toContain("Nothing unassigned");
    expect(html).not.toContain("data-on-site");
    expect(html).toMatch(/data-range-title="">Friday, December 4, 2026</);
  });

  it("at 9:30 PM EST, with no date, the day shown is still the yard's today (UTC is already tomorrow)", async () => {
    vi.setSystemTime(new Date("2026-12-01T02:30:00.000Z"));
    try {
      const html = await render({ view: "day" });
      expect(listScheduleJobs).toHaveBeenCalledWith("2026-11-30", "2026-11-30");
      expect(listSiteRentalCandidates).toHaveBeenCalledWith("2026-11-30");
      expect(html).toMatch(/data-range-title="">Monday, November 30, 2026</);
    } finally {
      vi.setSystemTime(new Date("2026-12-01T17:00:00.000Z"));
    }
  });

  it("previous and next step one day, across the month end", async () => {
    const html = await render({ view: "day", date: "2026-12-31" });
    expect(hrefFor(html, "Previous day")).toBe("/schedule?view=day&date=2026-12-30");
    expect(hrefFor(html, "Next day")).toBe("/schedule?view=day&date=2027-01-01");
  });

  it("the day's calendar blocks are still listed", async () => {
    const html = await render({ view: "day", date: "2026-12-03" });
    expect(html).toContain("8:00 AM–10:00 AM");
  });
});

describe("/schedule week view", () => {
  it("drivers in rows, days in columns, Unassigned last; each day heading opens the day", async () => {
    const html = await render({ view: "week", date: "2026-12-03" });
    expect(listScheduleJobs).toHaveBeenCalledWith("2026-11-29", "2026-12-05");
    const rows = Array.from(html.matchAll(/<tr[^>]*data-lane="([^"]+)"/g)).map((m) => m[1]);
    expect(rows).toEqual(["Amy Driver", "Zed Driver", "Unassigned"]);
    const heads = links(html).filter((a) => a["data-day"]);
    expect(heads.map((a) => a["data-day"])).toEqual(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]);
    expect(heads.every((a) => a.href === `/schedule?view=day&date=${a["data-day"]}`)).toBe(true);
    expect(html).toMatch(/data-day="2026-11-29"[^>]*>Sun 29</);
  });

  it("a job sits in its driver's row under its day", async () => {
    const html = await render({ view: "week", date: "2026-12-03" });
    const amyCells = Array.from(lane(html, "Amy Driver", "tr").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)).map((m) => m[1]);
    expect(amyCells).toHaveLength(7);
    expect(amyCells[4]).toContain("10 Oak Ave"); // Thu Dec 3
    expect(amyCells.filter((c) => c.includes("data-job-id"))).toHaveLength(1);
    expect(lane(html, "Unassigned", "tr")).toContain("22 Elm St");
  });

  it("previous / next step a week across the year end", async () => {
    const html = await render({ view: "week", date: "2026-12-29" });
    expect(hrefFor(html, "Previous week")).toBe("/schedule?view=week&date=2026-12-22");
    expect(hrefFor(html, "Next week")).toBe("/schedule?view=week&date=2027-01-05");
    expect(html).toMatch(/data-range-title="">Dec 27 – Jan 2, 2027</);
  });
});

describe("/schedule access", () => {
  it("a non-staff visitor is turned away before anything is read", async () => {
    staffOk = false;
    await expect(render({ view: "day", date: "2026-12-03" })).rejects.toThrow(/denied/);
    expect(listScheduleJobs).not.toHaveBeenCalled();
    expect(listBlocks).not.toHaveBeenCalled();
    expect(listSiteRentalCandidates).not.toHaveBeenCalled();
  });
});
