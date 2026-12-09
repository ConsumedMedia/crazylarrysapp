/**
 * Unit test — renders /driver/calendar to HTML with the calendar query
 * mocked. No database. The yard clock is fixed at Tue Dec 8, 2026, 12:00 PM
 * EST.
 *
 * Widths: jsdom/static markup has no CSS layout, so "tablet" and "phone" are
 * checked here through the responsive classes each view relies on (one column
 * on a phone, seven week columns from iPad landscape, lanes side by side from
 * iPad portrait) and the 48px tap-target classes. The real widths (375, 768,
 * 834, 1180) are checked in the browser.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { CalendarJob } from "@/lib/driver/calendar-view";

const base: CalendarJob = {
  id: "j",
  type: "delivery",
  status: "assigned",
  scheduled_date: "2026-12-08",
  route_order: null,
  driver_id: "d-amy",
  driver_name: "Amy Driver",
  is_mine: false,
  full_detail: false,
  size: "20yd",
  address: "1 Main St",
  unit_number: null,
  job_tags: [],
  detail: null,
};
const j = (over: Partial<CalendarJob>): CalendarJob => ({ ...base, ...over });
const detail = (name: string, notes: string | null = null) => ({
  booking_id: `b-${name}`,
  booking_status: "confirmed",
  payment_status: "paid",
  customer_name: name,
  customer_company: null,
  customer_phone: "+15555550123",
  customer_email: "x@example.com",
  placement_notes: notes,
  debris_type: "Yard waste",
});

let JOBS: CalendarJob[] = [];
let REFUSED = false;
const listCalendarJobs = vi.fn(async (from: string, to: string) => (void from, void to, REFUSED ? { refused: true as const, jobs: [] as [] } : { refused: false as const, jobs: JOBS }));
vi.mock("@/lib/driver/calendar", () => ({ listCalendarJobs: (f: string, t: string) => listCalendarJobs(f, t) }));

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T17:00:00.000Z"));
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  REFUSED = false;
  JOBS = [
    j({ id: "mine1", is_mine: true, full_detail: true, driver_id: "d-me", driver_name: "Yolanda Me", route_order: 1, address: "10 Oak Ave", unit_number: "20-004", detail: detail("Pat Mine", "Behind the garage") }),
    j({ id: "amy1", route_order: 1, address: "22 Elm St", unit_number: "20-007", job_tags: ["heavy_construction"] }),
    j({ id: "amy2", route_order: 2, type: "pickup", size: "15yd", address: "5 Pine Rd" }),
    j({ id: "un1", driver_id: null, driver_name: null, status: "unassigned", scheduled_date: "2026-12-09", address: "7 Birch Ct" }),
    j({ id: "zed1", driver_id: "d-zed", driver_name: "Zed Driver", status: "completed", scheduled_date: "2026-12-10", route_order: 1, address: "3 Ash Ln" }),
    j({ id: "mine2", is_mine: true, full_detail: true, driver_id: "d-me", driver_name: "Yolanda Me", type: "pickup", scheduled_date: "2026-12-12", address: "8 Cedar Dr", detail: detail("Lee Mine") }),
  ];
  listCalendarJobs.mockClear();
});

async function render(sp: { view?: string; date?: string; who?: string }) {
  const { default: Page } = await import("./page");
  return renderToStaticMarkup(await Page({ searchParams: sp }));
}

function links(html: string): Array<Record<string, string>> {
  return Array.from(html.matchAll(/<a\s([^>]*)>/g)).map((m) =>
    Object.fromEntries(Array.from(m[1].matchAll(/([\w-]+)="([^"]*)"/g)).map((a) => [a[1], a[2].replace(/&amp;/g, "&")])),
  );
}
const hrefFor = (html: string, ariaLabel: string) => links(html).find((a) => a["aria-label"] === ariaLabel)?.href;

/** One job card's HTML (an <a> for own jobs, a <div> otherwise; cards hold no nested div or a). */
function card(html: string, id: string): string {
  const m = html.match(new RegExp(`<(a|div)[^>]*data-job-id="${id}"[^>]*>[\\s\\S]*?</\\1>`));
  expect(m, `card ${id}`).not.toBeNull();
  return m![0];
}
const cardIds = (html: string) => Array.from(html.matchAll(/data-job-id="([^"]+)"/g)).map((m) => m[1]);
const classOf = (html: string, attr: string) => html.match(new RegExp(`<[a-z]+[^>]*${attr}[^>]*>`))![0];

describe("defaults: this week, all drivers", () => {
  it("opens on the yard's week (Sun Dec 6 - Sat Dec 12) for all drivers", async () => {
    const html = await render({});
    expect(listCalendarJobs).toHaveBeenCalledWith("2026-12-06", "2026-12-12");
    expect(html).toContain("Dec 6 – Dec 12, 2026");
    expect(Array.from(html.matchAll(/data-week-day="([^"]+)"/g)).map((m) => m[1])).toEqual([
      "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12",
    ]);
    const tabs = links(html);
    expect(tabs.find((a) => a["data-who"] === "all")?.["aria-current"]).toBe("true");
    expect(tabs.find((a) => a["data-who"] === "mine")?.["aria-current"]).toBeUndefined();
    expect(tabs.find((a) => a["aria-current"] === "page")?.href).toBe("/driver/calendar?view=week&date=2026-12-08&who=all");
    expect(cardIds(html)).toEqual(["mine1", "amy1", "amy2", "un1", "zed1", "mine2"]);
  });

  it("with the clock at 9:30 PM EST on Dec 12 (already Dec 13 in UTC), the week is still Dec 6-12", async () => {
    vi.setSystemTime(new Date("2026-12-13T02:30:00.000Z"));
    try {
      await render({});
      expect(listCalendarJobs).toHaveBeenCalledWith("2026-12-06", "2026-12-12");
    } finally {
      vi.setSystemTime(new Date("2026-12-08T17:00:00.000Z"));
    }
  });

  it("an impossible date falls back to the yard's today", async () => {
    await render({ view: "week", date: "2026-02-31" });
    expect(listCalendarJobs).toHaveBeenCalledWith("2026-12-06", "2026-12-12");
  });

  it("today's column is marked", async () => {
    const html = await render({});
    expect(classOf(html, 'data-week-day="2026-12-08"')).toContain("border-ink");
    expect(classOf(html, 'data-week-day="2026-12-09"')).not.toContain("border-ink ");
  });
});

describe("own jobs vs other drivers' jobs", () => {
  it("own job: highlighted, tagged Yours, links to its job page, shows the customer and notes", async () => {
    const c = card(await render({}), "mine1");
    expect(c).toMatch(/^<a /);
    expect(c).toContain('href="/driver/mine1"');
    expect(c).toContain('data-mine="true"');
    expect(c).toContain("border-l-pink");
    expect(c).toContain("Yours");
    expect(c).toContain("Pat Mine");
    expect(c).toContain("Behind the garage");
  });

  it("another driver's job: not a link, no customer details; shows type, size, unit, tags, stop, status, address and driver", async () => {
    const html = await render({});
    const c = card(html, "amy1");
    expect(c).toMatch(/^<div /);
    expect(c).not.toContain("href=");
    expect(c).toContain('data-mine="false"');
    expect(c).not.toContain("Yours");
    expect(c).not.toContain("data-customer");
    expect(c).not.toContain("data-notes");
    expect(c).not.toContain("heavy_construction");
    for (const s of ["Delivery", "20 yd", "20-007", "heavy construction", "Stop 1", "Assigned", "22 Elm St", "Amy Driver"]) expect(c, s).toContain(s);
    expect(card(html, "un1")).toContain("Unassigned");
    expect(card(html, "un1")).toContain("No stop yet");
    expect(card(html, "zed1")).toContain("✓ Done");
  });

  it("a staff/owner account (full detail on someone else's job) sees the customer, but the card still isn't a link", async () => {
    JOBS = [j({ id: "admin-view", full_detail: true, detail: detail("Sam Customer", "Gate code in notes") })];
    const c = card(await render({}), "admin-view");
    expect(c).toMatch(/^<div /);
    expect(c).toContain("Sam Customer");
    expect(c).toContain("Gate code in notes");
    expect(c).not.toContain("Yours");
  });

  it("My jobs: only the signed-in driver's, same range", async () => {
    const html = await render({ who: "mine" });
    expect(listCalendarJobs).toHaveBeenCalledWith("2026-12-06", "2026-12-12");
    expect(cardIds(html)).toEqual(["mine1", "mine2"]);
    expect(links(html).find((a) => a["data-who"] === "mine")?.["aria-current"]).toBe("true");
  });
});

describe("day view", () => {
  it("all drivers: your lane first, then others by name, Unassigned last (even when empty)", async () => {
    const html = await render({ view: "day", date: "2026-12-08" });
    expect(listCalendarJobs).toHaveBeenCalledWith("2026-12-08", "2026-12-08");
    expect(html).toContain("Tuesday, December 8, 2026");
    expect(Array.from(html.matchAll(/data-lane="([^"]+)"/g)).map((m) => m[1])).toEqual(["Yolanda Me", "Amy Driver", "Unassigned"]);
    expect(html).toContain("Nothing unassigned");
    expect(cardIds(html)).toEqual(["mine1", "amy1", "amy2"]);
    expect(classOf(html, 'data-lane="Yolanda Me"')).toContain("border-pink");
  });

  it("only that day's jobs, even if the query returned more", async () => {
    const html = await render({ view: "day", date: "2026-12-09" });
    expect(cardIds(html)).toEqual(["un1"]);
  });

  it("my jobs: one list, or a plain message", async () => {
    expect(cardIds(await render({ view: "day", date: "2026-12-08", who: "mine" }))).toEqual(["mine1"]);
    expect(await render({ view: "day", date: "2026-12-09", who: "mine" })).toContain("No jobs for you this day.");
  });
});

describe("month view", () => {
  it("asks for the 42-day grid and links each day to its day view, keeping whose jobs", async () => {
    const html = await render({ view: "month", date: "2026-12-08" });
    expect(listCalendarJobs).toHaveBeenCalledWith("2026-11-29", "2027-01-09");
    expect(html).toContain("December 2026");
    expect(links(html).find((a) => a["data-day"] === "2026-12-08")?.href).toBe("/driver/calendar?view=day&date=2026-12-08&who=all");
    const mine = await render({ view: "month", date: "2026-12-08", who: "mine" });
    expect(links(mine).find((a) => a["data-day"] === "2026-12-10")?.href).toBe("/driver/calendar?view=day&date=2026-12-10&who=mine");
  });

  it("counts per day, with your own jobs called out on all drivers", async () => {
    const html = await render({ view: "month", date: "2026-12-08" });
    const cellHtml = html.match(/<a[^>]*data-day="2026-12-08"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(cellHtml).toContain("2 deliveries");
    expect(cellHtml).toContain("1 pickup");
    expect(cellHtml).toContain("1 yours");
    const mine = await render({ view: "month", date: "2026-12-08", who: "mine" });
    const mineCell = mine.match(/<a[^>]*data-day="2026-12-08"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(mineCell).toContain("1 delivery");
    expect(mineCell).not.toContain("pickup");
    expect(mineCell).not.toContain("yours");
  });

  it("today's cell is outlined", async () => {
    const html = await render({ view: "month", date: "2026-12-20" });
    expect(classOf(html, 'data-day="2026-12-08"')).toContain("outline-[3px]");
    expect(classOf(html, 'data-day="2026-12-09"')).not.toContain("outline-[3px]");
  });
});

describe("navigation keeps view, date and whose jobs", () => {
  it("previous / today / next", async () => {
    const week = await render({ view: "week", date: "2026-12-08", who: "mine" });
    expect(hrefFor(week, "Previous week")).toBe("/driver/calendar?view=week&date=2026-12-01&who=mine");
    expect(hrefFor(week, "Next week")).toBe("/driver/calendar?view=week&date=2026-12-15&who=mine");
    expect(links(week).find((a) => a.href?.startsWith("/driver/calendar?view=week&who=mine") && !a["aria-label"])?.href).toBe("/driver/calendar?view=week&who=mine");
    const month = await render({ view: "month", date: "2027-01-31" });
    expect(hrefFor(month, "Next month")).toBe("/driver/calendar?view=month&date=2027-02-01&who=all");
    const day = await render({ view: "day", date: "2026-12-31" });
    expect(hrefFor(day, "Next day")).toBe("/driver/calendar?view=day&date=2027-01-01&who=all");
  });

  it("view tabs keep the date and whose jobs; the toggle keeps view and date", async () => {
    const html = await render({ view: "day", date: "2026-12-09", who: "mine" });
    const hrefs = links(html).map((a) => a.href);
    expect(hrefs).toContain("/driver/calendar?view=week&date=2026-12-09&who=mine");
    expect(hrefs).toContain("/driver/calendar?view=month&date=2026-12-09&who=mine");
    expect(hrefs).toContain("/driver/calendar?view=day&date=2026-12-09&who=all");
  });
});

describe("tablet and phone layout (responsive classes)", () => {
  it("week: one column on a phone and portrait tablet, seven from landscape (lg)", async () => {
    const grid = classOf(await render({}), "data-week-grid");
    expect(grid).toContain("grid-cols-1");
    expect(grid).toContain("lg:grid-cols-7");
    expect(grid).not.toMatch(/(^|[\s"])(sm|md):grid-cols-7/);
  });

  it("day lanes: stacked on a phone, two across from portrait tablet, three from landscape", async () => {
    const lanes = classOf(await render({ view: "day", date: "2026-12-08" }), "data-day-lanes");
    expect(lanes).toContain("grid-cols-1");
    expect(lanes).toContain("md:grid-cols-2");
    expect(lanes).toContain("lg:grid-cols-3");
  });

  it("month: seven columns at every width, taller cells from portrait tablet", async () => {
    const html = await render({ view: "month", date: "2026-12-08" });
    expect(html).toContain("grid grid-cols-7");
    const cellTag = classOf(html, 'data-day="2026-12-08"');
    expect(cellTag).toContain("min-h-[72px]");
    expect(cellTag).toContain("md:min-h-[104px]");
  });

  it("every nav control and the own-job card are at least 48px tall", async () => {
    const html = await render({});
    const nav = html.match(/<div[^>]*data-calendar-nav[^>]*>[\s\S]*$/)![0];
    const navLinks = Array.from(nav.matchAll(/<a\s[^>]*>/g)).slice(0, 8).map((m) => m[0]);
    expect(navLinks).toHaveLength(8);
    for (const a of navLinks) expect(a).toContain("min-h-12");
    expect(card(html, "mine1")).toContain("min-h-12");
  });
});

describe("inactive driver", () => {
  it("says the calendar isn't available and shows no jobs", async () => {
    REFUSED = true;
    const html = await render({});
    expect(html).toContain("data-refused");
    expect(html).toContain("isn&#x27;t available while your driver account is inactive");
    expect(cardIds(html)).toEqual([]);
  });
});
