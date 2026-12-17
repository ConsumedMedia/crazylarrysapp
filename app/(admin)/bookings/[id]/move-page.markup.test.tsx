/**
 * Booking page wiring for moves: when the Move panel shows, what it is told
 * (movable or why not, using the yard's today; the delivery job's driver; the
 * reserved unit; a live pay link; the QuickBooks invoice), and what the
 * change requests get for "Approve and move".
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { formHooksMock } from "@/test/form-hooks";
import type { BookingDetail } from "@/lib/bookings/types";
import type { BookingMoveRow } from "@/lib/bookings/move";
import type { MoveBookingPanelProps } from "./_components/MoveBookingPanel";
import type { RequestMoveContext } from "../../requests/_components/ResolveRequestForm";

vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));
vi.mock("@/lib/auth/requireStaff", () => ({ requireStaff: async () => ({ userId: "staff-1", role: "owner" }) }));
vi.mock("../actions", () => ({
  changeStatusAction: vi.fn(),
  setAgreementAction: vi.fn(),
  refundAction: vi.fn(),
  applyDrivewayFeeAction: vi.fn(),
  removeDrivewayFeeAction: vi.fn(),
  recordPaymentAction: vi.fn(),
  sendInvoiceAction: vi.fn(),
  checkPaymentAction: vi.fn(),
}));
vi.mock("./pay-link-actions", () => ({ resendPayLinkAction: vi.fn() }));
vi.mock("./move-actions", () => ({ moveBookingAction: vi.fn(), approveAndMoveAction: vi.fn(), moveAvailabilityAction: vi.fn() }));
vi.mock("@/lib/bookings/pricing", () => ({ getPricingConfig: async () => ({ settings: { driveway_fee_rate: 50 } }) }));
vi.mock("@/lib/pay-links/settings", () => ({ getPayLinkSettings: async () => ({ enabled: false }) }));

let panel: MoveBookingPanelProps | null;
const requestForms: Array<{ id: string; move?: RequestMoveContext }> = [];
vi.mock("./_components/MoveBookingPanel", () => ({
  MoveBookingPanel: (p: MoveBookingPanelProps) => {
    panel = p;
    return <div data-stub="move-panel" />;
  },
}));
vi.mock("../../requests/_components/ResolveRequestForm", () => ({
  ResolveRequestForm: (p: { id: string; move?: RequestMoveContext }) => {
    requestForms.push(p);
    return null;
  },
}));

let detail: BookingDetail;
let moves: BookingMoveRow[];
let liveLink: boolean;
const driverLookups: string[] = [];
let requests: Array<Record<string, unknown>>;
vi.mock("@/lib/bookings/queries", () => ({ getBookingDetail: async () => detail }));
vi.mock("@/lib/bookings/move", () => ({
  listBookingMoves: async () => moves,
  getDriverName: async (id: string) => (driverLookups.push(id), "Marcus Test"),
}));
vi.mock("@/lib/bookings/change-requests", () => ({ listChangeRequestsForBooking: async () => requests }));
vi.mock("@/lib/pay-links/booking-state", () => ({
  getPayLinkState: async () => ({
    active: liveLink ? { id: "pl", status: "active", createdAt: "2026-12-09T15:00:00Z", createdByName: null, endedAt: null, endedReason: null, agreementAckAt: null, chargeStartedAt: null, paidAt: null } : null,
    links: [],
    remindersSent: 0,
    lastReminderAt: null,
    deliveries: [],
  }),
}));

// Yard today: Thu Dec 10 2026 (11:30 PM Eastern, already Dec 11 in UTC).
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-11T04:30:00.000Z"));
});
afterAll(() => vi.useRealTimers());

type Job = BookingDetail["jobs"][number];
const job = (over: Partial<Job> = {}): Job =>
  ({ id: "j1", booking_id: "bk-1", type: "delivery", driver_id: null, scheduled_date: "2026-12-14", status: "unassigned", route_order: null, completed_at: null, ...over }) as Job;

function make(b: Partial<BookingDetail["booking"]> = {}, jobs: Job[] = [job()], invoiceId: string | null = null): BookingDetail {
  return {
    booking: {
      id: "bk-1",
      customer_id: "c1",
      dumpster_id: null,
      size_requested: "20yd",
      delivery_address: "1 Test St",
      delivery_date: "2026-12-14",
      pickup_date: "2026-12-21",
      status: "confirmed",
      placement_notes: null,
      debris_type: null,
      subtotal: 350,
      tax: 25.38,
      total: 375.38,
      quickbooks_invoice_id: null,
      payment_status: "paid",
      docusign_status: "not_sent",
      driveway_fee_applied: false,
      driveway_fee_amount: null,
      driveway_fee_applied_by: null,
      driveway_fee_applied_at: null,
      driveway_fee_note: null,
      driveway_fee_qb_invoice_id: null,
      source: "staff",
      created_by: "staff-1",
      created_at: "2026-12-01T15:00:00.000Z",
      updated_at: "2026-12-01T15:00:00.000Z",
      ...b,
    },
    dumpsterUnitNumber: b.dumpster_id ? "20-3" : null,
    drivewayFeeStaffName: null,
    createdByName: null,
    paymentRecordedByName: null,
    customer: { id: "c1", profile_id: null, full_name: "Pat Example", email: "pat@crazylarrys.test", phone: null, company_name: null },
    invoice: invoiceId ? ({ id: "inv-1", booking_id: "bk-1", status: "paid", quickbooks_invoice_id: invoiceId, sync_status: "synced" } as BookingDetail["invoice"]) : null,
    jobs,
    history: [],
  };
}

async function render() {
  const { default: Page } = await import("./page");
  return renderToStaticMarkup(await Page({ params: { id: "bk-1" } }));
}

beforeEach(() => {
  panel = null;
  requestForms.length = 0;
  driverLookups.length = 0;
  detail = make();
  moves = [];
  liveLink = false;
  requests = [];
});

describe("Move panel on the booking page", () => {
  it("confirmed: shown, movable, with the yard's today and nothing to warn about", async () => {
    const html = await render();
    expect(html).toContain('data-stub="move-panel"');
    expect(panel).toMatchObject({
      bookingId: "bk-1",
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
    });
    expect(driverLookups).toEqual([]);
  });

  it("the delivery job's driver is looked up and named; the reserved unit is named", async () => {
    detail = make({ dumpster_id: "u1" }, [job({ driver_id: "d1", status: "assigned" })]);
    await render();
    expect(driverLookups).toEqual(["d1"]);
    expect(panel).toMatchObject({ hasDriver: true, driverName: "Marcus Test", unitNumber: "20-3", movable: { movable: true } });
  });

  it("delivery today (yard day) with a driver: not movable, with the Dispatch message", async () => {
    detail = make({ delivery_date: "2026-12-10", pickup_date: "2026-12-17" }, [job({ driver_id: "d1", status: "assigned", scheduled_date: "2026-12-10" })]);
    await render();
    expect(panel!.movable).toEqual({ movable: false, reason: "A driver is assigned to this job. Unassign it in Dispatch first." });
  });

  it("a live pay link and a QuickBooks invoice reach the review step", async () => {
    liveLink = true;
    detail = make({ payment_status: "unpaid" }, [job()], "1042");
    await render();
    expect(panel).toMatchObject({ livePayLink: true, invoiceId: "1042" });
  });

  it("delivered with no moves: no panel; with earlier moves: shown with the history, not movable", async () => {
    detail = make({ status: "delivered" }, [job({ status: "completed" })]);
    expect(await render()).not.toContain('data-stub="move-panel"');
    moves = [{ id: "m1" } as BookingMoveRow];
    expect(await render()).toContain('data-stub="move-panel"');
    expect(panel!.moves).toEqual(moves);
    expect(panel!.movable.movable).toBe(false);
  });

  it("a completed delivery job's driver is not the job the move would change", async () => {
    detail = make({ status: "delivered" }, [job({ status: "completed", driver_id: "d9" })]);
    moves = [{ id: "m1" } as BookingMoveRow];
    await render();
    expect(driverLookups).toEqual([]);
    expect(panel).toMatchObject({ hasDriver: false, driverName: null });
  });

  it("the panel sits right after the Booking details, before Contact", async () => {
    const html = await render();
    expect(html.indexOf('data-stub="move-panel"')).toBeGreaterThan(html.indexOf(">Booking<"));
    expect(html.indexOf('data-stub="move-panel"')).toBeLessThan(html.indexOf(">Contact<"));
  });
});

describe("change requests on the booking page", () => {
  const REQ = { id: "cr-1", booking_id: "bk-1", requested_delivery_date: "2026-12-17", requested_pickup_date: null, reason: "Need it later", status: "pending", staff_response: null, created_at: "2026-12-09T15:00:00Z", resolved_at: null };

  it("a pending request gets the current dates, the asked-for date and the warnings", async () => {
    requests = [REQ];
    liveLink = true;
    detail = make({}, [job()], "1042");
    await render();
    expect(requestForms).toEqual([
      expect.objectContaining({
        id: "cr-1",
        move: {
          currentDeliveryDate: "2026-12-14",
          currentPickupDate: "2026-12-21",
          requestedDeliveryDate: "2026-12-17",
          // the yard's today (11:30 PM Eastern, already Dec 11 in UTC)
          today: "2026-12-10",
          livePayLink: true,
          invoiceId: "1042",
          blockedReason: null,
        },
      }),
    ]);
  });

  it("when the booking can't move, the request is told why", async () => {
    requests = [REQ];
    detail = make({ delivery_date: "2026-12-10", pickup_date: "2026-12-17" }, [job({ driver_id: "d1", scheduled_date: "2026-12-10" })]);
    await render();
    expect(requestForms[0].move!.blockedReason).toBe("A driver is assigned to this job. Unassign it in Dispatch first.");
  });
});
