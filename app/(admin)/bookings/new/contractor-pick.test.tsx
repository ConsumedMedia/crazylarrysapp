/**
 * A company with several contacts and no default (Shaffer Construction),
 * driven through the real form code in both staff forms: the search lists all
 * three under one header and nothing is picked until staff choose. Enter with
 * no row highlighted picks nothing; a fresh result list starts with no row
 * highlighted; picking a contact offers the company's default address first
 * but fills no address field.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement } from "react";
import { formHooksMock } from "@/test/form-hooks";
import { mount } from "@/test/mini-render";
import type { CustomerHit, PickedCustomer } from "@/lib/customers/search-shared";
import type { PricingConfig } from "@/lib/bookings/pricing";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});
vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));
vi.mock("@/app/(customer)/book/_components/AvailabilityCalendar", () => ({ AvailabilityCalendar: () => null }));

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const group = (first: boolean) => ({ companyId: "k-s", company: "Shaffer Construction", size: 3, hasDefault: false, alias: null, first });
const HITS: CustomerHit[] = ["Chuck", "Greg", "Travis"].map((name, i) => ({
  id: id(i + 1),
  name,
  phone: `+1614555021${i}`,
  company: "Shaffer Construction",
  bookings: 0,
  contractor: { companyId: "k-s", company: "Shaffer Construction", role: null },
  group: group(i === 0),
}));
const PICKED = (n: number): PickedCustomer => ({
  id: id(n),
  name: HITS[n - 1].name,
  email: null,
  phone: HITS[n - 1].phone,
  company: "Shaffer Construction",
  bookings: 0,
  addresses: [
    { label: "1 Yard Rd, Columbus, OH 43004", parts: { street: "1 Yard Rd", city: "Columbus", state: "OH", zip: "43004" }, companyDefault: true },
    { label: "3 Site Rd, Columbus, OH 43004", parts: { street: "3 Site Rd", city: "Columbus", state: "OH", zip: "43004" } },
  ],
  consent: { onFile: false, last: null },
  contractor: { company: "Shaffer Construction", role: null, notes: ["Use the contact for the job."] },
});
const pickAction = vi.fn(async (pid: string) => ({ ok: true as const, customer: PICKED(Number(pid.slice(-1))) }));
vi.mock("./customer-actions", () => ({
  searchCustomersAction: async () => ({ ok: true, hits: HITS }),
  pickCustomerAction: (pid: string) => pickAction(pid),
  emailOwnerAction: async () => ({ ok: true, name: null }),
}));
vi.mock("@/lib/bookings/staff-create", () => ({ staffCreateBooking: vi.fn() }));
vi.mock("@/lib/pay-links/staff", () => ({ createPayLinkBooking: vi.fn(), PayLinkError: class PayLinkError extends Error {} }));
vi.mock("@/lib/notifications/notify", () => ({ notifyBookingConfirmation: async () => {} }));
vi.mock("@/lib/bookings/mutations", () => ({}));
vi.mock("@/lib/auth/requireStaff", () => ({ NotAuthorizedError: class NotAuthorizedError extends Error {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {} }));

import { NewBookingForm } from "./_components/NewBookingForm";
import { PayLinkBookingForm } from "./_components/PayLinkBookingForm";

const pricing = {
  sizes: [{ size: "15yd", base_price: 350, included_days: 7, included_tons: 2, is_active: true }],
  settings: { tax_rate: 0.0725 },
  bookingReady: true,
} as unknown as PricingConfig;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  pickAction.mockClear();
});
afterEach(() => vi.useRealTimers());

const key = (f: ReturnType<typeof mount>, k: string) => {
  (f.input("contactName").props.onKeyDown as (e: unknown) => void)({ key: k, preventDefault() {} });
  f.hosts();
};
const options = (f: ReturnType<typeof mount>) => f.hosts().filter((h) => h.props.role === "option");

for (const { label, Form } of [
  { label: "off form", Form: NewBookingForm },
  { label: "pay-link form", Form: PayLinkBookingForm },
]) {
  describe(label, () => {
    const start = async () => {
      const f = mount(() => createElement(Form, { pricing, customer: null }));
      f.type("contactName", "Shaffer");
      await vi.advanceTimersByTimeAsync(250);
      return f;
    };

    it("all three contacts listed under one 'pick' header; none highlighted, nothing picked, nothing filled", async () => {
      const f = await start();
      expect(options(f).map((o) => o.text)).toEqual([
        expect.stringContaining("Chuck"),
        expect.stringContaining("Greg"),
        expect.stringContaining("Travis"),
      ]);
      expect(options(f).every((o) => o.props["aria-selected"] === false)).toBe(true);
      expect(f.text()).toContain("Shaffer Construction · 3 contacts · no default — pick the one for this job");
      expect(pickAction).not.toHaveBeenCalled();
      expect(f.text()).not.toContain("Existing customer");
      expect(f.input("contactPhone").props.value).toBe("");
      expect(f.input("contactName").props["aria-activedescendant"]).toBeUndefined();
    });

    it("Enter with no row highlighted picks nothing", async () => {
      const f = await start();
      key(f, "Enter");
      await vi.advanceTimersByTimeAsync(0);
      expect(pickAction).not.toHaveBeenCalled();
      expect(options(f)).toHaveLength(3);
    });

    it("staff choose: arrow to the second contact, Enter picks exactly that one", async () => {
      const f = await start();
      key(f, "ArrowDown");
      key(f, "ArrowDown");
      expect(options(f).map((o) => o.props["aria-selected"])).toEqual([false, true, false]);
      key(f, "Enter");
      await vi.advanceTimersByTimeAsync(0);
      expect(pickAction).toHaveBeenCalledTimes(1);
      expect(pickAction).toHaveBeenCalledWith(id(2));
      expect(f.input("contactName").props.value).toBe("Greg");
    });

    it("after a pick: company details and notes in the banner, company default offered first, no address field filled", async () => {
      const f = await start();
      f.pickResult(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(pickAction).toHaveBeenCalledWith(id(3));
      const t = f.text();
      expect(t).toContain("Shaffer Construction");
      expect(t).toContain("Note: Use the contact for the job.");
      expect(t.indexOf("Company default · 1 Yard Rd")).toBeGreaterThan(-1);
      expect(t.indexOf("Company default · 1 Yard Rd")).toBeLessThan(t.indexOf("3 Site Rd"));
      for (const n of ["street", "city", "zip"]) expect(f.input(n).props.value, n).toBe("");
      f.click("Company default · 1 Yard Rd");
      expect(f.input("street").props.value).toBe("1 Yard Rd");
    });

    it("a new result list starts with nothing highlighted, even after arrowing in the last one", async () => {
      const f = await start();
      key(f, "ArrowDown");
      expect(options(f)[0].props["aria-selected"]).toBe(true);
      f.type("contactName", "Shaffer C");
      await vi.advanceTimersByTimeAsync(250);
      expect(options(f).every((o) => o.props["aria-selected"] === false)).toBe(true);
      key(f, "Enter");
      await vi.advanceTimersByTimeAsync(0);
      expect(pickAction).not.toHaveBeenCalled();
    });
  });
}
