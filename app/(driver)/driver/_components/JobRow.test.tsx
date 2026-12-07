/**
 * Unit test: where the driver app offers "Call customer". On a Jobs row the
 * phone icon is there only for an open job with a number on file, and tapping
 * it opens the CallCustomer sheet (not a tel: link). On the job page the
 * number opens the same sheet. Driven through test/mini-render; no browser.
 */
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { mount } from "@/test/mini-render";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});
// The job page's Complete button needs the router and Supabase; not under test here.
vi.mock("./CompleteButton", () => ({ CompleteButton: () => null }));

import { JobRow } from "./JobRow";
import { JobDetailContent } from "./JobDetailContent";
import type { DispatchJob } from "@/lib/dispatch/types";

const JOB: DispatchJob = {
  id: "22222222-2222-4222-8222-222222222222",
  type: "delivery",
  status: "assigned",
  scheduled_date: "2026-12-08",
  route_order: 1,
  completed_at: null,
  driver_id: null,
  booking_id: "33333333-3333-4333-8333-333333333333",
  size_requested: "15yd" as DispatchJob["size_requested"],
  delivery_address: "1 Example St, Columbus, OH",
  debris_type: null,
  placement_notes: null,
  job_tags: [],
  job_tags_confirmed_at: null,
  booking_status: "confirmed",
  payment_status: "paid",
  dumpster_id: null,
  dumpster_unit: null,
  customer_name: "Pat Example",
  customer_phone: "6145550123",
  customer_company: null,
};

const row = (job: Partial<DispatchJob>) => mount(() => createElement(JobRow, { job: { ...JOB, ...job }, stopNumber: 1, isNext: true }));
const icon = (m: ReturnType<typeof row>) => m.hosts().find((h) => h.props["aria-label"] === "Call customer");
const sheet = (m: ReturnType<typeof row>) => m.hosts().find((h) => h.props.role === "dialog");
const tels = (m: ReturnType<typeof row>) => m.hosts().filter((h) => String(h.props.href ?? "").startsWith("tel:"));

describe("JobRow call icon", () => {
  it("open job with a phone: the icon is a button next to Open this job, and the row has no tel: link", () => {
    const m = row({});
    expect(m.text()).toContain("Open this job");
    expect(icon(m)?.type).toBe("button");
    expect(tels(m)).toEqual([]);
  });

  it("tapping the icon opens the sheet with the formatted number and a Call link", () => {
    const m = row({});
    (icon(m)!.props.onClick as () => void)();
    expect(sheet(m)).toBeDefined();
    expect(m.text()).toContain("(614) 555-0123");
    expect(tels(m).map((h) => h.props.href)).toEqual(["tel:+16145550123"]);
  });

  it("no phone on file: no icon, no sheet, no tel: link", () => {
    for (const customer_phone of [null, ""]) {
      const m = row({ customer_phone });
      expect(icon(m)).toBeUndefined();
      expect(sheet(m)).toBeUndefined();
      expect(tels(m)).toEqual([]);
    }
  });

  it("done job: no icon even with a phone", () => {
    const m = row({ status: "completed" });
    expect(m.text()).toContain("Completed");
    expect(icon(m)).toBeUndefined();
    expect(tels(m)).toEqual([]);
  });
});

describe("Job page customer number", () => {
  const page = (job: Partial<DispatchJob>) =>
    mount(() => createElement(JobDetailContent, { job: { ...JOB, ...job }, stopNumber: 1, stopTotal: 3, yardPhone: null }));

  it("the number is a button that opens the same sheet, not a tel: link", () => {
    const m = page({ customer_phone: "614-555-0123" });
    const btn = m.button("(614) 555-0123");
    expect(tels(m)).toEqual([]);
    (btn.props.onClick as () => void)();
    expect(sheet(m)).toBeDefined();
    expect(m.hosts().find((h) => h.props.id === sheet(m)!.props["aria-labelledby"])?.text).toBe("Pat Example");
    expect(tels(m).map((h) => h.props.href)).toEqual(["tel:+16145550123"]);
  });

  it("no phone on file: no number and no sheet", () => {
    const m = page({ customer_phone: null });
    expect(m.text()).toContain("Pat Example");
    expect(m.hosts().some((h) => h.props["aria-haspopup"] === "dialog")).toBe(false);
    expect(sheet(m)).toBeUndefined();
  });
});
