/**
 * Change requests: "Approve and move" through the real form (mini-render).
 * It reviews the move in the page (no confirm()), shows the real pickup date
 * (rental length kept), posts to the approve-and-move action with the
 * request, the note and Notify (checked by default). A pickup-only request
 * gets only Approve / Decline, and the help text says what each one does.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formHooksMock, formStateFor, formActionsUsed } from "@/test/form-hooks";
import { mount } from "@/test/mini-render";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});
vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));
vi.mock("./actions", () => ({ resolveRequestAction: vi.fn() }));
vi.mock("@/app/(admin)/bookings/[id]/move-actions", () => ({
  approveAndMoveAction: vi.fn(),
  moveBookingAction: vi.fn(),
  moveAvailabilityAction: vi.fn(),
}));

import { ResolveRequestForm, type RequestMoveContext } from "./_components/ResolveRequestForm";
import { resolveRequestAction } from "./actions";
import { approveAndMoveAction } from "@/app/(admin)/bookings/[id]/move-actions";

const REQ = "00000000-0000-0000-0000-0000000000c3";
const BK = "00000000-0000-0000-0000-0000000000b2";
const MOVE: RequestMoveContext = { currentDeliveryDate: "2026-12-14", currentPickupDate: "2026-12-19", requestedDeliveryDate: "2026-12-17", today: "2026-12-10" };
const form = (move?: RequestMoveContext) => mount(() => createElement(ResolveRequestForm, { id: REQ, bookingId: BK, move }));
type M = ReturnType<typeof form>;
const setNote = (m: M, v: string) => {
  const t = m.hosts().find((h) => h.type === "textarea")!;
  (t.props.onChange as (e: unknown) => void)({ target: { value: v } });
  m.hosts();
};

beforeEach(() => {
  formStateFor.clear();
  formActionsUsed.length = 0;
});

describe("a request with a new delivery date", () => {
  it("offers Approve and move to the asked-for date, Approve only, Decline; help text says what each does", () => {
    const m = form(MOVE);
    expect(m.hasButton("Approve and move to Thu, Dec 17")).toBe(true);
    expect(m.hasButton("Approve only")).toBe(true);
    expect(m.hasButton("Decline")).toBe(true);
    const t = m.text();
    expect(t).toContain(
      "Approve and move changes the delivery to the date the customer asked for; pickup moves with it and the rental length stays the same. Approve only records your answer and leaves the booking's dates as they are.",
    );
    expect(t).not.toContain("update the delivery/pickup date on the booking");
  });

  it("the review shows the real pickup date (5-day rental kept) and Notify starts checked", () => {
    const m = form(MOVE);
    m.click("Approve and move to");
    const t = m.text();
    expect(t).toContain("Delivery: Mon, Dec 14 → Thu, Dec 17");
    expect(t).toContain("Pickup: Sat, Dec 19 → Tue, Dec 22 (5-day rental kept)");
    expect(t).toContain("Any driver on the delivery job is removed and any reserved unit is released.");
    expect(m.input("notify").props.checked).toBe(true);
    expect(m.hasButton("Confirm approve and move")).toBe(true);
  });

  it("Confirm posts the request, the booking, the asked-for date, the expected date, the note, a request key and notify", () => {
    const m = form(MOVE);
    setNote(m, "See you Thursday");
    m.click("Approve and move to");
    expect(m.text()).toContain("Your note to the customer: See you Thursday");
    const fd = m.formData();
    expect(Object.fromEntries(Array.from(fd.entries()).filter(([k]) => k !== "requestKey"))).toEqual({
      requestId: REQ,
      bookingId: BK,
      newDeliveryDate: "2026-12-17",
      expectedDeliveryDate: "2026-12-14",
      staffResponse: "See you Thursday",
      notify: "on",
    });
    expect(fd.get("requestKey")).toMatch(/^[0-9a-f-]{36}$/);
    expect(formActionsUsed).toContain(approveAndMoveAction);
  });

  it("Notify off is not posted; the review says the customer won't be told", () => {
    const m = form(MOVE);
    m.click("Approve and move to");
    m.tick("notify", false);
    expect(m.formData().has("notify")).toBe(false);
    expect(m.text()).toContain("The customer won't be told");
  });

  it("pay link and QuickBooks warnings when the booking page passes them", () => {
    const m = form({ ...MOVE, livePayLink: true, invoiceId: "1042" });
    m.click("Approve and move to");
    expect(m.text()).toContain("A pay link is live.");
    expect(m.text()).toContain("QuickBooks invoice 1042 is not changed: its text still shows the old delivery date (Mon, Dec 14).");
  });

  it("Back returns to the choices", () => {
    const m = form(MOVE);
    m.click("Approve and move to");
    m.click("Back");
    expect(m.hasButton("Approve only")).toBe(true);
  });

  it("can't move now (booking page knows why): no Approve and move, the reason shown", () => {
    const m = form({ ...MOVE, blockedReason: "A driver is assigned to this job. Unassign it in Dispatch first." });
    expect(m.hasButton("Approve and move")).toBe(false);
    expect(m.text()).toContain("Can't move this booking now: A driver is assigned to this job. Unassign it in Dispatch first.");
  });

  it("after the move: the result replaces the form", () => {
    formStateFor.set(approveAndMoveAction, {
      ok: true,
      result: {
        moveId: "m1",
        bookingId: BK,
        replayed: false,
        oldDeliveryDate: "2026-12-14",
        oldPickupDate: "2026-12-19",
        newDeliveryDate: "2026-12-17",
        newPickupDate: "2026-12-22",
        rentalDays: 5,
        notifyCustomer: true,
        changeRequestId: REQ,
        clearedDriverId: null,
        releasedDumpsterId: null,
        livePayLink: false,
      },
      notice: { sent: true, outcomes: [{ channel: "email", status: "sent", category: null, redirected: false }] },
    });
    const t = form(MOVE).text();
    expect(t).toContain("Moved. Delivery Mon, Dec 14 → Thu, Dec 17, pickup Sat, Dec 19 → Tue, Dec 22 (5-day rental kept).");
    expect(t).toContain("The customer's change request was approved.");
    expect(t).toContain("Customer message · Email sent");
  });

  it("a request for today (the yard's day): Approve and move to today, with the same-day warning, posting today's date", () => {
    const m = form({ ...MOVE, requestedDeliveryDate: "2026-12-10" });
    expect(m.hasButton("Approve and move to Thu, Dec 10 (today)")).toBe(true);
    m.click("Approve and move to");
    const t = m.text();
    expect(t).toContain("Delivery: Mon, Dec 14 → Thu, Dec 10 (today)");
    expect(m.hosts().find((h) => h.props["data-testid"] === "move-same-day")?.text).toBe(
      "Delivery is TODAY. The job will be Unassigned: assign a driver in Dispatch now.",
    );
    expect(m.formData().get("newDeliveryDate")).toBe("2026-12-10");
  });

  it("a request for a day that has passed: no Approve and move, and why", () => {
    const m = form({ ...MOVE, requestedDeliveryDate: "2026-12-09" });
    expect(m.hasButton("Approve and move")).toBe(false);
    expect(m.hasButton("Approve only")).toBe(true);
    expect(m.text()).toContain("Can't move this booking now: the customer asked for Wed, Dec 9, which has already passed.");
  });

  it("after a same-day approve and move: (today) and the assign-a-driver line", () => {
    formStateFor.set(approveAndMoveAction, {
      ok: true,
      result: {
        moveId: "m1",
        bookingId: BK,
        replayed: false,
        oldDeliveryDate: "2026-12-14",
        oldPickupDate: "2026-12-19",
        newDeliveryDate: "2026-12-10",
        newPickupDate: "2026-12-15",
        rentalDays: 5,
        notifyCustomer: true,
        changeRequestId: REQ,
        clearedDriverId: null,
        releasedDumpsterId: null,
        livePayLink: false,
      },
      notice: null,
    });
    const t = form({ ...MOVE, requestedDeliveryDate: "2026-12-10" }).text();
    expect(t).toContain("Moved. Delivery Mon, Dec 14 → Thu, Dec 10 (today), pickup");
    expect(t).toContain("Delivery is TODAY and the job is Unassigned: assign a driver in Dispatch now.");
  });

  it("a refusal shows in the review", () => {
    formStateFor.set(approveAndMoveAction, { ok: false, error: "That request was already resolved." });
    const m = form(MOVE);
    m.click("Approve and move to");
    expect(m.text()).toContain("That request was already resolved.");
  });
});

describe("a pickup-only request, or no move context", () => {
  it("only Approve / Decline; help text says approving doesn't change the dates", () => {
    for (const m of [form({ ...MOVE, requestedDeliveryDate: null }), form()]) {
      expect(m.hasButton("Approve and move")).toBe(false);
      expect(m.hasButton("Approve")).toBe(true);
      expect(m.text()).toContain("Approving records your answer only: it doesn't change the booking's dates.");
    }
    expect(formActionsUsed).toContain(resolveRequestAction);
  });

  it("server-rendered markup has no confirm() and the corrected text", () => {
    const html = renderToStaticMarkup(createElement(ResolveRequestForm, { id: REQ, bookingId: BK, move: MOVE }));
    expect(html).not.toContain("confirm(");
    expect(html).toContain("Approve and move to Thu, Dec 17");
  });
});

describe("/requests list", () => {
  it("each request gets the booking's current dates, the asked-for date and the yard's today", async () => {
    vi.doMock("@/lib/bookings/change-requests", () => ({
      listPendingChangeRequests: async () => [
        {
          id: REQ,
          booking_id: BK,
          requested_delivery_date: "2026-12-17",
          requested_pickup_date: null,
          reason: "Later please",
          status: "pending",
          staff_response: null,
          created_at: "2026-12-09T15:00:00Z",
          resolved_at: null,
          customer_name: "Pat Example",
          booking_address: "1 Test St",
          booking_delivery_date: "2026-12-14",
          booking_pickup_date: "2026-12-19",
        },
      ],
    }));
    const seen: Array<{ move?: RequestMoveContext }> = [];
    vi.doMock("./_components/ResolveRequestForm", () => ({
      ResolveRequestForm: (p: { move?: RequestMoveContext }) => (seen.push(p), null),
    }));
    vi.doMock("@/lib/time/yard", async (orig) => ({ ...(await orig<object>()), yardToday: () => "2026-12-10" }));
    vi.resetModules();
    const { default: Page } = await import("./page");
    renderToStaticMarkup(await Page());
    expect(seen.map((p) => p.move)).toEqual([{ currentDeliveryDate: "2026-12-14", currentPickupDate: "2026-12-19", requestedDeliveryDate: "2026-12-17", today: "2026-12-10" }]);
  });
});
