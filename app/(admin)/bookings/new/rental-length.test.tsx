/**
 * Homeowner (5 days) / Contractor (7 days) on both staff booking forms, driven
 * through the real form code and the real server actions (only what lies
 * beyond the actions is replaced):
 *  - what the actions send, and that anything but 5 or 7 is refused;
 *  - the default follows the picked customer, and a staff override sticks;
 *  - changing the length re-checks a picked date and clears one that no
 *    longer fits, with the reason; Submit waits for the check.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement } from "react";
import { formHooksMock, formActionsUsed } from "@/test/form-hooks";
import { mount } from "@/test/mini-render";
import type { CustomerHit, PickedCustomer } from "@/lib/customers/search-shared";
import type { PricingConfig } from "@/lib/bookings/pricing";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});
vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));

// The calendar is the only way to pick a date: the test drives its prop and
// reads the rental length it was given.
let calendar: { onSelectDate: (d: string) => void; rentalDays?: number; size?: string } = { onSelectDate: () => {} };
vi.mock("@/app/(customer)/book/_components/AvailabilityCalendar", () => ({
  AvailabilityCalendar: (p: typeof calendar) => {
    calendar = p;
    return null;
  },
}));

const HOME_ID = "11111111-1111-4111-8111-111111111111";
const PRO_ID = "22222222-2222-4222-8222-222222222222";
const PRO2_ID = "33333333-3333-4333-8333-333333333333";
const base = (id: string, name: string): PickedCustomer => ({
  id,
  name,
  email: `${name.split(" ")[0].toLowerCase()}@crazylarrys.test`,
  phone: "614-555-0142",
  company: null,
  bookings: 1,
  addresses: [],
  consent: { onFile: false, last: null },
});
const CUSTOMERS: Record<string, PickedCustomer> = {
  [HOME_ID]: base(HOME_ID, "Pat Home"),
  [PRO_ID]: { ...base(PRO_ID, "Chuck Pro"), company: "Shaffer Construction", contractor: { company: "Shaffer Construction", role: "confirmed_default", notes: [] } },
  [PRO2_ID]: { ...base(PRO2_ID, "Greg Pro"), company: "Shaffer Construction", contractor: { company: "Shaffer Construction", role: null, notes: [] } },
};
let hits: CustomerHit[] = [];
const hit = (id: string): CustomerHit => ({ id, name: CUSTOMERS[id].name, phone: CUSTOMERS[id].phone, company: CUSTOMERS[id].company, bookings: 1 });
vi.mock("./customer-actions", () => ({
  searchCustomersAction: async () => ({ ok: true, hits }),
  pickCustomerAction: async (id: string) => ({ ok: true, customer: CUSTOMERS[id] }),
  emailOwnerAction: async () => ({ ok: true, name: null }),
}));

const staffCreateBooking = vi.fn(async (input: unknown) => (void input, { bookingId: "bk-1" }));
const createPayLinkBooking = vi.fn(async (input: unknown) => (void input, { bookingId: "bk-1", sent: [], url: null }));
vi.mock("@/lib/bookings/staff-create", () => ({ staffCreateBooking: (i: unknown) => staffCreateBooking(i) }));
vi.mock("@/lib/pay-links/staff", () => ({
  createPayLinkBooking: (i: unknown) => createPayLinkBooking(i),
  PayLinkError: class PayLinkError extends Error {},
}));
vi.mock("@/lib/notifications/notify", () => ({ notifyBookingConfirmation: async () => {} }));
vi.mock("@/lib/bookings/mutations", () => ({}));
vi.mock("@/lib/auth/requireStaff", () => ({ NotAuthorizedError: class NotAuthorizedError extends Error {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {} }));

import { NewBookingForm } from "./_components/NewBookingForm";
import { PayLinkBookingForm } from "./_components/PayLinkBookingForm";
import { createStaffBookingAction } from "../actions";
import { createPayLinkBookingAction } from "./pay-link-actions";

const pricing = {
  sizes: [{ size: "15yd", base_price: 350, included_days: 5, included_tons: 1, is_active: true }],
  settings: { tax_rate: 0.0725 },
  bookingReady: true,
} as unknown as PricingConfig;

/** /api/availability as the re-check sees it: `closedFor` lists the lengths a day does NOT fit. */
let closedFor: Record<string, number[]> = {};
let fetchFails = false;
const fetchCalls: string[] = [];
let releaseFetch: (() => void) | null = null;
let holdFetch = false;
/** Hold only the requests for this length (null = hold every request). */
let holdOnly: number | null = null;
const fakeFetch = vi.fn(async (url: string) => {
  fetchCalls.push(url);
  if (holdFetch && (holdOnly === null || url.includes(`rentalDays=${holdOnly}`))) await new Promise<void>((r) => (releaseFetch = r));
  if (fetchFails) return { ok: false, status: 500, json: async () => ({ error: "down" }) } as Response;
  const u = new URL(url, "http://x");
  const date = u.searchParams.get("from")!;
  const days = Number(u.searchParams.get("rentalDays"));
  const shut = (closedFor[date] ?? []).includes(days);
  return {
    ok: true,
    status: 200,
    json: async () => ({
      size: u.searchParams.get("size"),
      rentalDays: days,
      days: [{ date, total: 4, committed: shut ? 4 : 1, available: shut ? 0 : 3, state: shut ? "bookedout" : "open" }],
    }),
  } as unknown as Response;
});

const FORMS = [
  { label: "off form", Form: NewBookingForm, submit: "Create booking (unpaid)" },
  { label: "pay-link form", Form: PayLinkBookingForm, submit: "Book and send pay link" },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", fakeFetch);
  formActionsUsed.length = 0;
  staffCreateBooking.mockClear();
  createPayLinkBooking.mockClear();
  fakeFetch.mockClear();
  fetchCalls.length = 0;
  closedFor = {};
  fetchFails = false;
  holdFetch = false;
  holdOnly = null;
  releaseFetch = null;
  hits = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Form = ReturnType<typeof mount>;
/** Render once, so `calendar` holds THIS form's props (mount renders lazily). */
const rendered = (f: Form) => (f.hosts(), f);
const pressed = (f: Form, label: string) => f.button(label).props["aria-pressed"];
const kind = (f: Form) => (pressed(f, "Contractor") ? "contractor" : "homeowner");
async function pick(f: Form, id: string) {
  hits = [hit(id)];
  f.type("contactName", CUSTOMERS[id].name.split(" ")[0]);
  await vi.advanceTimersByTimeAsync(250);
  f.pickResult();
  await vi.advanceTimersByTimeAsync(0);
  f.hosts();
}
async function settle(f: Form) {
  await vi.advanceTimersByTimeAsync(0);
  f.hosts();
}
const fill = (f: Form) => {
  f.type("street", "1 Test St");
  f.type("city", "Columbus");
  f.type("zip", "43004");
};

for (const { label, Form, submit } of FORMS) {
  describe(`${label}: the choice and its default`, () => {
    const start = (customer: PickedCustomer | null = null) => rendered(mount(() => createElement(Form, { pricing, customer })));

    it("blank form: Homeowner, 5 days, with the price note; the calendar asks for 5", () => {
      const f = start();
      expect(kind(f)).toBe("homeowner");
      expect(f.input("rentalDays").props.value).toBe(5);
      expect(f.text()).toContain("Price is not adjusted for contractor days.");
      expect(calendar.rentalDays).toBe(5);
    });

    it("picking a contractor contact flips the default to Contractor (7)", async () => {
      const f = start();
      await pick(f, PRO_ID);
      expect(kind(f)).toBe("contractor");
      expect(f.input("rentalDays").props.value).toBe(7);
      expect(calendar.rentalDays).toBe(7);
    });

    it("picking a homeowner keeps Homeowner", async () => {
      const f = start();
      await pick(f, HOME_ID);
      expect(kind(f)).toBe("homeowner");
    });

    it("?customer= a contractor starts on Contractor", () => {
      const f = start(CUSTOMERS[PRO_ID]);
      expect(kind(f)).toBe("contractor");
      expect(f.input("rentalDays").props.value).toBe(7);
    });

    it("the override sticks: staff set Homeowner for a contractor and it survives edits and a date pick", async () => {
      const f = start();
      await pick(f, PRO_ID);
      f.click("Homeowner");
      expect(kind(f)).toBe("homeowner");
      f.type("contactEmail", "chuck@crazylarrys.test");
      fill(f);
      calendar.onSelectDate("2027-03-01");
      await settle(f);
      expect(kind(f)).toBe("homeowner");
      expect(f.input("rentalDays").props.value).toBe(5);
    });

    it("the override sticks the other way: Contractor for a homeowner", async () => {
      const f = start();
      await pick(f, HOME_ID);
      f.click("Contractor");
      f.type("contactPhone", "614-555-0199");
      expect(kind(f)).toBe("contractor");
    });

    it("Not this customer resets to the default (Homeowner), until staff change it again", async () => {
      const f = start();
      await pick(f, HOME_ID);
      f.click("Contractor");
      f.click("Not this customer");
      expect(kind(f)).toBe("homeowner");
      f.click("Contractor");
      f.type("contactName", "Someone New");
      expect(kind(f)).toBe("contractor");
    });

    it("a different customer resets to that customer's default", async () => {
      const f = start();
      await pick(f, PRO_ID);
      f.click("Homeowner");
      f.click("Not this customer");
      await pick(f, PRO2_ID);
      expect(kind(f)).toBe("contractor");
      f.click("Not this customer");
      f.click("Contractor");
      await pick(f, HOME_ID);
      expect(kind(f)).toBe("homeowner");
    });

    it("the summary shows the length and a pickup that follows it", () => {
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.hosts();
      expect(f.text()).toContain("15 yd · 5 days (Homeowner)");
      expect(f.text()).toContain("Sat, Mar 6");
      f.click("Contractor");
      expect(f.text()).toContain("15 yd · 7 days (Contractor)");
      expect(f.text()).toContain("Mon, Mar 8");
    });
  });

  describe(`${label}: changing the length re-checks the date`, () => {
    const start = () => rendered(mount(() => createElement(Form, { pricing, customer: null })));

    it("a date that doesn't fit 7 days is cleared, with the reason; Submit is disabled", async () => {
      closedFor = { "2027-03-01": [7] };
      const f = start();
      f.type("contactEmail", "x@crazylarrys.test");
      calendar.onSelectDate("2027-03-01");
      f.hosts();
      expect(f.button(submit).props.disabled).toBe(false);
      f.click("Contractor");
      expect(fetchCalls).toEqual(["/api/availability?size=15yd&from=2027-03-01&to=2027-03-01&rentalDays=7"]);
      await settle(f);
      expect(f.input("deliveryDate").props.value).toBe("");
      expect(f.text()).toContain("The delivery date was cleared: it isn't available for a 7-day Contractor rental.");
      expect(f.button(submit).props.disabled).toBe(true);
    });

    it("a date that still fits is kept, and no notice is shown", async () => {
      const f = start();
      f.type("contactEmail", "x@crazylarrys.test");
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      await settle(f);
      expect(f.input("deliveryDate").props.value).toBe("2027-03-01");
      expect(f.text()).not.toContain("was cleared");
      expect(f.button(submit).props.disabled).toBe(false);
    });

    it("Submit waits while the date is being re-checked", async () => {
      holdFetch = true;
      const f = start();
      f.type("contactEmail", "x@crazylarrys.test");
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      expect(f.button(submit).props.disabled).toBe(true);
      expect(f.text()).toContain("Checking the delivery date for 7 days");
      releaseFetch!();
      await settle(f);
      expect(f.button(submit).props.disabled).toBe(false);
    });

    it("a failed re-check clears the date (never keeps an unchecked one)", async () => {
      fetchFails = true;
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      await settle(f);
      expect(f.input("deliveryDate").props.value).toBe("");
      expect(f.text()).toContain("couldn't be re-checked for 7 days");
    });

    it("a re-check answered after staff picked another date doesn't clear the new date", async () => {
      closedFor = { "2027-03-01": [7] };
      holdFetch = true;
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      calendar.onSelectDate("2027-03-20");
      f.hosts();
      releaseFetch!();
      await settle(f);
      expect(f.input("deliveryDate").props.value).toBe("2027-03-20");
      expect(f.text()).not.toContain("was cleared");
    });

    it("picking another date during a re-check ends the wait at once (Submit is not held for the old check)", async () => {
      holdFetch = true;
      const f = start();
      f.type("contactEmail", "x@crazylarrys.test");
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      expect(f.button(submit).props.disabled).toBe(true);
      calendar.onSelectDate("2027-03-20");
      f.hosts();
      expect(f.text()).not.toContain("Checking the delivery date");
      expect(f.button(submit).props.disabled).toBe(false);
      releaseFetch!();
      await settle(f);
    });

    it("an older re-check answered after a newer one can't clear the date", async () => {
      // 03-01 doesn't fit 7 days but fits 5. Contractor (check held), then
      // back to Homeowner (answered: fits). The late 7-day answer is stale.
      closedFor = { "2027-03-01": [7] };
      holdFetch = true;
      holdOnly = 7;
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.click("Contractor");
      f.click("Homeowner");
      await settle(f);
      releaseFetch!();
      await settle(f);
      expect(kind(f)).toBe("homeowner");
      expect(f.input("deliveryDate").props.value).toBe("2027-03-01");
      expect(f.text()).not.toContain("was cleared");
    });

    it("a pick that flips the default re-checks the picked date too", async () => {
      closedFor = { "2027-03-01": [7] };
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.hosts();
      await pick(f, PRO_ID);
      await settle(f);
      expect(kind(f)).toBe("contractor");
      expect(f.input("deliveryDate").props.value).toBe("");
      expect(f.text()).toContain("isn't available for a 7-day Contractor rental");
    });

    it("no date picked: nothing to re-check, no request", () => {
      const f = start();
      f.click("Contractor");
      f.click("Homeowner");
      expect(fetchCalls).toEqual([]);
    });

    it("clicking the length already chosen re-checks nothing", () => {
      const f = start();
      calendar.onSelectDate("2027-03-01");
      f.click("Homeowner");
      expect(fetchCalls).toEqual([]);
    });
  });
}

describe("what the real actions send", () => {
  it("off form: Homeowner sends 5, Contractor sends 7", async () => {
    for (const [choice, days] of [["Homeowner", 5], ["Contractor", 7]] as const) {
      staffCreateBooking.mockClear();
      formActionsUsed.length = 0;
      const f = rendered(mount(() => createElement(NewBookingForm, { pricing, customer: null })));
      f.type("contactName", "Pat Example");
      f.type("contactEmail", "pat@crazylarrys.test");
      fill(f);
      f.click(choice);
      calendar.onSelectDate("2027-03-01");
      await settle(f);
      const [action] = formActionsUsed as Array<(s: unknown, fd: FormData) => Promise<unknown>>;
      await action({ ok: false }, f.formData());
      expect(staffCreateBooking).toHaveBeenCalledTimes(1);
      expect(staffCreateBooking.mock.calls[0][0]).toMatchObject({ rentalDays: days, deliveryDate: "2027-03-01" });
    }
  });

  it("pay-link form: Book and the plain button both send the chosen length", async () => {
    const f = rendered(mount(() => createElement(PayLinkBookingForm, { pricing, customer: null })));
    await pick(f, PRO_ID);
    fill(f);
    calendar.onSelectDate("2027-03-01");
    await settle(f);
    const [payLink, plain] = formActionsUsed as Array<(s: unknown, fd: FormData) => Promise<unknown>>;
    await payLink({ ok: false }, f.formData());
    await plain({ ok: false }, f.formData());
    expect(createPayLinkBooking.mock.calls[0][0]).toMatchObject({ rentalDays: 7 });
    expect(staffCreateBooking.mock.calls[0][0]).toMatchObject({ rentalDays: 7 });
  });

  it("pay-link form: a homeowner sends 5 through both buttons", async () => {
    const f = rendered(mount(() => createElement(PayLinkBookingForm, { pricing, customer: null })));
    await pick(f, HOME_ID);
    fill(f);
    calendar.onSelectDate("2027-03-01");
    await settle(f);
    const [payLink, plain] = formActionsUsed as Array<(s: unknown, fd: FormData) => Promise<unknown>>;
    await payLink({ ok: false }, f.formData());
    await plain({ ok: false }, f.formData());
    expect(createPayLinkBooking.mock.calls[0][0]).toMatchObject({ rentalDays: 5 });
    expect(staffCreateBooking.mock.calls[0][0]).toMatchObject({ rentalDays: 5 });
  });

  const tampered: Array<[string, string | null]> = [
    ["missing", null],
    ["empty", ""],
    ["6", "6"],
    ["1", "1"],
    ["0", "0"],
    ["60", "60"],
    ["-5", "-5"],
    ["7.0", "7.0"],
    ["5.5", "5.5"],
    [" 7", " 7"],
    ["7 ", "7 "],
    ["07", "07"],
    ["0x7", "0x7"],
    ["7e0", "7e0"],
    ["seven", "seven"],
  ];
  for (const [name, value] of tampered) {
    it(`rentalDays ${name}: both actions refuse it and call nothing below`, async () => {
      const fd = new FormData();
      fd.set("size", "15yd");
      fd.set("deliveryDate", "2027-03-01");
      fd.set("contactName", "Pat");
      fd.set("contactEmail", "pat@crazylarrys.test");
      if (value !== null) fd.set("rentalDays", value);
      const a = await createStaffBookingAction({ ok: false }, fd);
      const b = await createPayLinkBookingAction({ ok: false }, fd);
      expect(a).toEqual({ ok: false, error: "Pick Homeowner (5 days) or Contractor (7 days)." });
      expect(b).toEqual({ ok: false, error: "Pick Homeowner (5 days) or Contractor (7 days)." });
      expect(staffCreateBooking).not.toHaveBeenCalled();
      expect(createPayLinkBooking).not.toHaveBeenCalled();
    });
  }

  it("a pickup date in the form is never passed on (the database derives it)", async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({
      size: "15yd", deliveryDate: "2027-03-01", rentalDays: "7", street: "1 Test St", city: "Columbus", state: "OH", zip: "43004",
      contactName: "Pat", contactEmail: "pat@crazylarrys.test", pickupDate: "2027-04-30", pickup_date: "2027-04-30", p_pickup_date: "2027-04-30",
    })) fd.set(k, v);
    await createStaffBookingAction({ ok: false }, fd);
    await createPayLinkBookingAction({ ok: false }, fd);
    for (const sent of [staffCreateBooking.mock.calls[0][0], createPayLinkBooking.mock.calls[0][0]]) {
      expect(JSON.stringify(sent)).not.toContain("2027-04-30");
      expect(sent).toMatchObject({ rentalDays: 7, deliveryDate: "2027-03-01" });
    }
  });
});
