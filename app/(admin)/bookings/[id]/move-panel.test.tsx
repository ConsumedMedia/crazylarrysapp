/**
 * The Move panel, driven through the real component (mini-render): open it,
 * the calendar loads this booking's availability, pick a day, give a reason,
 * review, and what the Confirm form would post. The review names every
 * consequence: old → new dates with the rental length kept, the driver who
 * is removed, the unit released, whether the customer is told, the live pay
 * link and the QuickBooks invoice text. No confirm() anywhere.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { formHooksMock, formStateFor } from "@/test/form-hooks";
import { mount } from "@/test/mini-render";
import type { MoveCalendarDay } from "@/lib/bookings/move";
import type { MoveBookingPanelProps } from "./_components/MoveBookingPanel";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});
vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));

const asked: Array<[string, string, string]> = [];
let calendar: (from: string, to: string) => MoveCalendarDay[];
vi.mock("./move-actions", () => ({
  moveBookingAction: vi.fn(),
  approveAndMoveAction: vi.fn(),
  moveAvailabilityAction: async (id: string, from: string, to: string) => {
    asked.push([id, from, to]);
    return { ok: true, days: calendar(from, to) };
  },
}));

import { MoveBookingPanel } from "./_components/MoveBookingPanel";
import { moveBookingAction } from "./move-actions";
import { addDays } from "@/lib/availability/dates";

const ID = "00000000-0000-0000-0000-0000000000b2";
const day = (date: string, over: Partial<MoveCalendarDay> = {}): MoveCalendarDay => ({
  date,
  total: 6,
  committed: 0,
  available: 6,
  // As booking_move_availability now says: only days before today are past.
  state: date < "2026-12-10" ? "past" : "open",
  tooFar: false,
  ...over,
});
const SPECIAL: Record<string, Partial<MoveCalendarDay>> = {
  "2026-12-16": { state: "closed", available: 0 },
  "2026-12-18": { state: "bookedout", available: 0, committed: 6 },
  "2026-12-22": { state: "limited", available: 1, committed: 5 },
};
function range(from: string, to: string) {
  const out: MoveCalendarDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(day(d, SPECIAL[d]));
  return out;
}

const PROPS: MoveBookingPanelProps = {
  bookingId: ID,
  deliveryDate: "2026-12-14",
  pickupDate: "2026-12-21",
  today: "2026-12-10",
  movable: { movable: true },
  hasDriver: false,
  driverName: null,
  unitNumber: null,
  livePayLink: false,
  invoiceId: null,
  moves: [],
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

async function open(props: Partial<MoveBookingPanelProps> = {}) {
  const m = mount(() => createElement(MoveBookingPanel, { ...PROPS, ...props }));
  m.click("Move to another date");
  await flush();
  m.hosts();
  return m;
}
type M = Awaited<ReturnType<typeof open>>;
const dayHost = (m: M, d: string) => m.hosts().find((h) => h.props["data-day"] === d)!;
const pick = (m: M, d: string) => {
  const h = dayHost(m, d);
  if (h.type !== "button") throw new Error(`${d} is not pickable`);
  (h.props.onClick as () => void)();
  m.hosts();
};
const setReason = (m: M, v: string) => {
  const t = m.hosts().find((h) => h.type === "textarea" && h.props.name === "reason")!;
  (t.props.onChange as (e: unknown) => void)({ currentTarget: { value: v } });
  m.hosts();
};

beforeEach(() => {
  asked.length = 0;
  calendar = range;
  formStateFor.clear();
});

describe("Move panel: closed", () => {
  it("one button, says pickup moves with it and price doesn't change; nothing loaded yet", () => {
    const m = mount(() => createElement(MoveBookingPanel, PROPS));
    expect(m.hasButton("Move to another date")).toBe(true);
    expect(m.text()).toContain("Pickup moves with it; the rental length stays the same. Price and payment don't change.");
    expect(asked).toHaveLength(0);
  });

  it("not movable: the reason, word for word, and no button", () => {
    const m = mount(() =>
      createElement(MoveBookingPanel, { ...PROPS, movable: { movable: false, reason: "A driver is assigned to this job. Unassign it in Dispatch first." } }),
    );
    expect(m.text()).toContain("A driver is assigned to this job. Unassign it in Dispatch first.");
    expect(m.hasButton("Move to another date")).toBe(false);
  });
});

describe("Move panel: picking a date", () => {
  it("loads this booking's month (the month of its delivery date)", async () => {
    await open();
    expect(asked).toEqual([[ID, "2026-11-29", "2027-01-09"]]);
  });

  it("a delivery in a later month opens on that month", async () => {
    await open({ deliveryDate: "2027-01-20", pickupDate: "2027-01-27" });
    expect(asked).toEqual([[ID, "2026-12-27", "2027-02-06"]]);
  });

  it("a delivery today or earlier opens on this month, even on the last day of the month (today stays in view)", async () => {
    await open({ deliveryDate: "2026-11-30", pickupDate: "2026-12-07" });
    expect(asked).toEqual([[ID, "2026-11-29", "2027-01-09"]]);
    asked.length = 0;
    await open({ today: "2026-12-31", deliveryDate: "2026-12-20", pickupDate: "2026-12-27" });
    expect(asked).toEqual([[ID, "2026-11-29", "2027-01-09"]]);
  });

  it("only open or limited days from today on, not the current date, not too far, can be picked", async () => {
    calendar = (f, t) => range(f, t).map((d) => (d.date === "2026-12-30" ? { ...d, tooFar: true } : d));
    const m = await open();
    for (const d of ["2026-12-08", "2026-12-09", "2026-12-14", "2026-12-16", "2026-12-18", "2026-12-30"]) {
      expect(dayHost(m, d).type, d).toBe("div");
    }
    for (const d of ["2026-12-10", "2026-12-11", "2026-12-17", "2026-12-22"]) expect(dayHost(m, d).type, d).toBe("button");
    expect(dayHost(m, "2026-12-10").text).toContain("Today · Open");
    expect(dayHost(m, "2026-12-14").text).toContain("Now");
    expect(dayHost(m, "2026-12-22").text).toContain("1 left");
    expect(dayHost(m, "2026-12-30").text).toContain("Too far");
  });

  it("today is offered only when the database says it is open: closed or booked out today can't be picked", async () => {
    calendar = (f, t) => range(f, t).map((d) => (d.date === "2026-12-10" ? { ...d, state: "bookedout", available: 0 } : d));
    const m = await open();
    expect(dayHost(m, "2026-12-10").type).toBe("div");
    expect(dayHost(m, "2026-12-10").text).toContain("Today · Booked out");
    calendar = (f, t) => range(f, t).map((d) => (d.date === "2026-12-10" ? { ...d, state: "closed", available: 0 } : d));
    expect(dayHost(await open(), "2026-12-10").type).toBe("div");
    calendar = (f, t) => range(f, t).map((d) => (d.date === "2026-12-10" ? { ...d, state: "past", available: 0 } : d));
    expect(dayHost(await open(), "2026-12-10").type).toBe("div");
  });

  it("picking today says (today)", async () => {
    const m = await open();
    pick(m, "2026-12-10");
    expect(m.text()).toContain("New delivery Thu, Dec 10 (today), pickup Thu, Dec 17");
  });

  it("picking shows the new delivery and the pickup that keeps the rental length", async () => {
    const m = await open();
    pick(m, "2026-12-17");
    expect(m.text()).toContain("New delivery Thu, Dec 17, pickup Thu, Dec 24");
    expect(dayHost(m, "2026-12-24").text).toContain("Pickup");
  });

  it("the next month asks for the next range", async () => {
    const m = await open();
    m.click("›");
    await flush();
    expect(asked.at(-1)).toEqual([ID, "2026-12-27", "2027-02-06"]);
  });

  it("Review needs a date and a reason", async () => {
    const m = await open();
    m.click("Review move");
    expect(m.text()).toContain("Pick a new delivery date.");
    pick(m, "2026-12-17");
    setReason(m, "   ");
    m.click("Review move");
    expect(m.text()).toContain("Give a reason for the move.");
    expect(m.hasButton("Confirm move")).toBe(false);
  });

  it("the reason is labelled staff only", async () => {
    const m = await open();
    expect(m.text()).toContain("Reason (staff only — never shown to the customer)");
  });

  it("Notify the customer starts checked", async () => {
    const m = await open();
    expect(m.input("notifyChoice").props.checked).toBe(true);
  });
});

describe("Move panel: review step", () => {
  async function reviewed(props: Partial<MoveBookingPanelProps> = {}, notify = true) {
    const m = await open(props);
    pick(m, "2026-12-17");
    setReason(m, "  Customer asked  ");
    if (!notify) m.tick("notifyChoice", false);
    m.click("Review move");
    return m;
  }

  it("old → new for both dates, rental kept, customer told, price unchanged; no warnings when none apply", async () => {
    const m = await reviewed();
    const t = m.text();
    expect(t).toContain("Delivery: Mon, Dec 14 → Thu, Dec 17");
    expect(t).toContain("Pickup: Mon, Dec 21 → Thu, Dec 24 (7-day rental kept)");
    expect(t).toContain("The customer gets an email with the new dates, and a text if they agreed to texts.");
    expect(t).toContain("Price and payment don't change.");
    expect(t).toContain("Reason (staff only): Customer asked");
    expect(m.hosts().some((h) => h.props["data-testid"] === "move-warning")).toBe(false);
    expect(t).not.toMatch(/driver|Unit /i);
  });

  it("a same-day move: (today) on the delivery line and, first, the assign-a-driver warning", async () => {
    const m = await open({ hasDriver: true, driverName: "Marcus Test", livePayLink: true });
    pick(m, "2026-12-10");
    setReason(m, "Customer is ready now");
    m.click("Review move");
    const t = m.text();
    expect(t).toContain("Delivery: Mon, Dec 14 → Thu, Dec 10 (today)");
    const same = m.hosts().find((h) => h.props["data-testid"] === "move-same-day");
    expect(same?.text).toBe("Delivery is TODAY. The job will be Unassigned: assign a driver in Dispatch now.");
    expect(t.indexOf("Delivery is TODAY")).toBeLessThan(t.indexOf("A pay link is live"));
    expect(t).toContain("Marcus Test will be removed from the delivery job.");
    expect(m.formData().get("newDeliveryDate")).toBe("2026-12-10");
  });

  it("a move to tomorrow: no same-day warning", async () => {
    const m = await open();
    pick(m, "2026-12-11");
    setReason(m, "x");
    m.click("Review move");
    expect(m.hosts().some((h) => h.props["data-testid"] === "move-same-day")).toBe(false);
    expect(m.text()).not.toContain("(today)");
  });

  it("names the driver who will be removed and the unit released", async () => {
    const m = await reviewed({ hasDriver: true, driverName: "Marcus Test", unitNumber: "20-3" });
    expect(m.text()).toContain("Marcus Test will be removed from the delivery job. It goes back to Unassigned in Dispatch.");
    expect(m.text()).toContain("Unit 20-3 will be released back to the yard.");
  });

  it("a live pay link: warns that texts and emails already sent show the old date", async () => {
    const m = await reviewed({ livePayLink: true });
    expect(m.text()).toContain(
      "A pay link is live. It stays live, and the pay page and its reminders will show the new dates, but the texts and emails already sent show the old delivery date.",
    );
  });

  it("a QuickBooks invoice: says its text still shows the old delivery date", async () => {
    const m = await reviewed({ invoiceId: "1042" });
    expect(m.text()).toContain("QuickBooks invoice 1042 is not changed: its text still shows the old delivery date (Mon, Dec 14).");
  });

  it("Confirm posts the booking, the new and the expected date, the trimmed reason, a fresh request key and notify", async () => {
    const m = await reviewed();
    expect(m.hasButton("Confirm move")).toBe(true);
    const fd = m.formData();
    expect(fd.get("id")).toBe(ID);
    expect(fd.get("newDeliveryDate")).toBe("2026-12-17");
    expect(fd.get("expectedDeliveryDate")).toBe("2026-12-14");
    expect(String(fd.get("reason")).trim()).toBe("Customer asked");
    expect(fd.get("requestKey")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fd.get("notify")).toBe("on");
  });

  it("Notify off: not posted, and the review says the customer won't be told", async () => {
    const m = await reviewed({}, false);
    expect(m.formData().has("notify")).toBe(false);
    expect(m.text()).toContain("The customer won't be told: Notify the customer is off.");
  });

  it("each review gets its own request key; Back keeps the choices", async () => {
    const m = await reviewed();
    const first = m.formData().get("requestKey");
    m.click("Back");
    expect(m.text()).toContain("New delivery Thu, Dec 17, pickup Thu, Dec 24");
    m.click("Review move");
    expect(m.formData().get("requestKey")).not.toBe(first);
  });
});

describe("Move panel: result and history", () => {
  const RESULT = {
    moveId: "m1",
    bookingId: ID,
    replayed: false,
    oldDeliveryDate: "2026-12-14",
    oldPickupDate: "2026-12-21",
    newDeliveryDate: "2026-12-17",
    newPickupDate: "2026-12-24",
    rentalDays: 7,
    notifyCustomer: true,
    changeRequestId: null,
    clearedDriverId: "d1",
    releasedDumpsterId: null,
    livePayLink: true,
  };

  it("after a move: what changed, the driver removed, the pay link, and each customer channel", () => {
    formStateFor.set(moveBookingAction, {
      ok: true,
      result: RESULT,
      notice: {
        sent: true,
        outcomes: [
          { channel: "email", status: "sent", category: null, redirected: true, redirectedVia: "CL_NOTIFICATIONS_TEST_EMAIL" },
          { channel: "sms", status: "skipped", category: "no_consent", redirected: false },
        ],
      },
    });
    const m = mount(() => createElement(MoveBookingPanel, { ...PROPS, deliveryDate: "2026-12-17", pickupDate: "2026-12-24", driverName: "Marcus Test" }));
    const t = m.text();
    expect(t).toContain("Moved. Delivery Mon, Dec 14 → Thu, Dec 17, pickup Mon, Dec 21 → Thu, Dec 24 (7-day rental kept).");
    expect(t).toContain("Marcus Test was removed from the delivery job.");
    expect(t).toContain("A pay link is live");
    expect(t).toContain("Customer message · Email sent — to the test address (CL_NOTIFICATIONS_TEST_EMAIL)");
    expect(t).toContain("Customer message · Text not sent: the customer hasn't agreed to texts");
  });

  it("after a same-day move: (today) and the assign-a-driver line", () => {
    formStateFor.set(moveBookingAction, { ok: true, result: { ...RESULT, newDeliveryDate: "2026-12-10", newPickupDate: "2026-12-17" }, notice: null });
    const t = mount(() => createElement(MoveBookingPanel, { ...PROPS, deliveryDate: "2026-12-10", pickupDate: "2026-12-17" })).text();
    expect(t).toContain("Moved. Delivery Mon, Dec 14 → Thu, Dec 10 (today), pickup");
    expect(t).toContain("Delivery is TODAY and the job is Unassigned: assign a driver in Dispatch now.");
  });

  it("notify off, and a message that could not go out, say so", () => {
    formStateFor.set(moveBookingAction, { ok: true, result: { ...RESULT, notifyCustomer: false }, notice: null });
    expect(mount(() => createElement(MoveBookingPanel, PROPS)).text()).toContain("Customer not notified: Notify the customer was off.");
    formStateFor.set(moveBookingAction, { ok: true, result: RESULT, notice: { sent: false, reason: "booking_changed" } });
    expect(mount(() => createElement(MoveBookingPanel, PROPS)).text()).toContain(
      "Customer message not sent: the booking's dates changed again before it went out. Tell the customer yourself.",
    );
  });

  it("a refusal shows in the review step", async () => {
    formStateFor.set(moveBookingAction, { ok: false, error: "No units of this size are free for the whole rental from that day. Pick another date." });
    const m = await open();
    pick(m, "2026-12-17");
    setReason(m, "x");
    m.click("Review move");
    expect(m.text()).toContain("No units of this size are free for the whole rental from that day. Pick another date.");
  });

  it("earlier moves: when, who, the dates, request, driver, notified, and the staff reason", () => {
    const m = mount(() =>
      createElement(MoveBookingPanel, {
        ...PROPS,
        movable: { movable: false, reason: "Only a confirmed booking that has not been delivered can be moved." },
        moves: [
          {
            id: "m1",
            oldDeliveryDate: "2026-12-14",
            oldPickupDate: "2026-12-21",
            newDeliveryDate: "2026-12-17",
            newPickupDate: "2026-12-24",
            reason: "Rain",
            notifyCustomer: false,
            fromChangeRequest: true,
            driverRemoved: true,
            unitReleased: true,
            movedByName: "Office Owner",
            movedAt: "2026-12-10T15:00:00Z",
          },
        ],
      }),
    );
    const t = m.text();
    expect(t).toContain("Dec 10, 10:00 AM");
    expect(t).toContain("by Office Owner: delivery Mon, Dec 14 → Thu, Dec 17, pickup Mon, Dec 21 → Thu, Dec 24");
    expect(t).toContain("customer's request · driver removed · unit released · customer not notified");
    expect(t).toContain("Reason: Rain");
    expect(m.hasButton("Move to another date")).toBe(false);
  });
});

describe("Move panel: button colours in both themes", () => {
  // bg-ink is near-black in light and near-white in dark, so text on it must be
  // text-surface (flips with it), never text-white (white on near-white in dark).
  // Disabled looks like every other button in the app: the same colours at 60%.
  const cls = (m: M, label: string) => String(m.button(label).props.className).split(/\s+/);

  it("Review move: ink with surface text, dimmed when disabled", async () => {
    const m = await open();
    const c = cls(m, "Review move");
    expect(c).toEqual(expect.arrayContaining(["bg-ink", "text-surface", "hover:bg-ink-2", "disabled:opacity-60"]));
    expect(c).not.toContain("text-white");
    expect(m.button("Review move").props.disabled).toBeFalsy(); // never disabled: Review explains what's missing instead
  });

  it("Move to another date, Cancel and Back: outlined, text inherits ink", async () => {
    const closed = mount(() => createElement(MoveBookingPanel, PROPS));
    const moveCls = cls(closed, "Move to another date");
    expect(moveCls).toEqual(expect.arrayContaining(["border-2", "border-ink"]));
    const m = await open();
    expect(cls(m, "Cancel")).toEqual(expect.arrayContaining(["border-2", "border-line"]));
    pick(m, "2026-12-17");
    setReason(m, "Customer asked");
    m.click("Review move");
    expect(cls(m, "Back")).toEqual(expect.arrayContaining(["border-2", "border-line"]));
    for (const c of [moveCls, cls(m, "Back")]) expect(c.some((x) => x.startsWith("text-white"))).toBe(false);
  });

  it("Confirm move: pink with white text (pink is the same in both themes), dimmed when disabled", async () => {
    const m = await open();
    pick(m, "2026-12-17");
    setReason(m, "Customer asked");
    m.click("Review move");
    expect(cls(m, "Confirm move")).toEqual(expect.arrayContaining(["bg-pink", "text-white", "disabled:opacity-60"]));
  });

  it("nothing in the panel puts white text on ink", async () => {
    const m = await open();
    pick(m, "2026-12-17");
    setReason(m, "Customer asked");
    const pickHosts = m.hosts();
    m.click("Review move");
    for (const h of [...pickHosts, ...m.hosts()]) {
      const c = String(h.props.className ?? "").split(/\s+/);
      if (c.includes("bg-ink")) expect(c, h.text).not.toContain("text-white");
    }
  });
});
