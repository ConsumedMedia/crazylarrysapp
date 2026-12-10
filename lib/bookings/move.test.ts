/**
 * Unit test — no database. The staff session client is a fake that records
 * what is sent. Moves go through the staff session (never the service role),
 * refusals reach staff as readable messages, and the calendar reads the
 * booking's own availability.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const rpcCalls: Array<[string, Record<string, unknown>]> = [];
let rpcResult: { data: unknown; error: unknown };
let tableRows: unknown[];
const tableCalls: unknown[][] = [];
const assertStaff = vi.fn(async () => ({ userId: "s1", role: "staff" }));
const serviceClient = vi.fn();

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/requireStaff", () => ({ assertStaff: () => assertStaff() }));
vi.mock("@/lib/supabase/service", () => ({ createServiceClient: () => serviceClient() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push([name, args]);
      return rpcResult;
    },
    from: (table: string) => {
      tableCalls.push(["from", table]);
      const chain = {
        select: (cols: string) => (tableCalls.push(["select", cols]), chain),
        eq: (c: string, v: unknown) => (tableCalls.push(["eq", c, v]), chain),
        order: async (c: string, o: unknown) => (tableCalls.push(["order", c, o]), { data: tableRows, error: null }),
        maybeSingle: async () => ({ data: tableRows[0] ?? null, error: null }),
      };
      return chain;
    },
  }),
}));

const BOOKING = "00000000-0000-0000-0000-0000000000b2";
const KEY = "00000000-0000-0000-0000-0000000000a1";
const CR = "00000000-0000-0000-0000-0000000000c3";
const RAW = {
  move_id: "m1",
  booking_id: BOOKING,
  replayed: false,
  old_delivery_date: "2026-12-14",
  old_pickup_date: "2026-12-21",
  new_delivery_date: "2026-12-17",
  new_pickup_date: "2026-12-24",
  rental_days: 7,
  notify_customer: true,
  change_request_id: null,
  cleared_driver_id: null,
  released_dumpster_id: null,
  live_pay_link: false,
};
const INPUT = {
  bookingId: BOOKING,
  newDeliveryDate: "2026-12-17",
  expectedDeliveryDate: "2026-12-14",
  reason: "Customer asked",
  notifyCustomer: true,
  requestKey: KEY,
};

beforeEach(() => {
  rpcCalls.length = 0;
  tableCalls.length = 0;
  assertStaff.mockClear();
  rpcResult = { data: RAW, error: null };
  tableRows = [];
});

describe("moveBooking", () => {
  it("calls staff_move_booking with the staff session and every argument", async () => {
    const { moveBooking } = await import("./move");
    const r = await moveBooking({ ...INPUT, changeRequestId: CR, requestResponse: "  See you then  " });
    expect(assertStaff).toHaveBeenCalled();
    expect(serviceClient).not.toHaveBeenCalled();
    expect(rpcCalls).toEqual([
      [
        "staff_move_booking",
        {
          p_booking_id: BOOKING,
          p_new_delivery_date: "2026-12-17",
          p_expected_delivery_date: "2026-12-14",
          p_reason: "Customer asked",
          p_notify_customer: true,
          p_request_key: KEY,
          p_change_request_id: CR,
          p_request_response: "See you then",
        },
      ],
    ]);
    expect(r.newPickupDate).toBe("2026-12-24");
  });

  it("no change request: both request arguments null; notify off is sent as false", async () => {
    const { moveBooking } = await import("./move");
    await moveBooking({ ...INPUT, notifyCustomer: false, requestResponse: "   " });
    expect(rpcCalls[0][1]).toMatchObject({ p_change_request_id: null, p_request_response: null, p_notify_customer: false });
  });

  it("bad input never reaches the database", async () => {
    const { moveBooking, MoveError } = await import("./move");
    for (const bad of [
      { bookingId: "../x" },
      { requestKey: "k" },
      { newDeliveryDate: "2026-02-30" },
      { expectedDeliveryDate: "" },
      { changeRequestId: "nope" },
      { requestResponse: "x".repeat(1001) },
    ]) {
      await expect(moveBooking({ ...INPUT, ...bad })).rejects.toBeInstanceOf(MoveError);
    }
    expect(rpcCalls).toHaveLength(0);
  });

  it("not staff: refused before the database", async () => {
    assertStaff.mockRejectedValueOnce(new Error("Staff access required"));
    const { moveBooking } = await import("./move");
    await expect(moveBooking(INPUT)).rejects.toThrow("Staff access required");
    expect(rpcCalls).toHaveLength(0);
  });

  it.each([
    ["driver_assigned", "A driver is assigned to this job. Unassign it in Dispatch first."],
    ["booking_changed", "This booking was just changed by someone else. Reload the page and try again."],
    ["unavailable", "No units of this size are free for the whole rental from that day. Pick another date."],
    ["blocked", "That day is closed for deliveries of this size. Pick another date."],
    ["too_far", "The new delivery date can be at most 180 days from today."],
    ["past_date", "The new delivery date must be tomorrow or later."],
    ["delivered", "This booking has already been delivered."],
    ["request_resolved", "That request was already resolved."],
  ])("refusal %s reaches staff as a readable message", async (hint, message) => {
    rpcResult = { data: null, error: { code: "P0001", message: "raw database text", hint } };
    const { moveBooking } = await import("./move");
    await expect(moveBooking(INPUT)).rejects.toMatchObject({ name: "MoveError", code: hint, message });
  });

  it("a unit out on a job keeps its own wording", async () => {
    rpcResult = { data: null, error: { code: "P0001", message: "The unit on this booking is out on a job. Sort it out in Dispatch first.", hint: "not_movable" } };
    const { moveBooking } = await import("./move");
    await expect(moveBooking(INPUT)).rejects.toThrow("The unit on this booking is out on a job. Sort it out in Dispatch first.");
  });

  it("forbidden, missing and unknown errors", async () => {
    const { moveBooking } = await import("./move");
    rpcResult = { data: null, error: { code: "42501", message: "Only staff can move bookings" } };
    await expect(moveBooking(INPUT)).rejects.toThrow("Only staff can move bookings.");
    rpcResult = { data: null, error: { code: "P0002", message: "Booking x not found" } };
    await expect(moveBooking(INPUT)).rejects.toThrow("That booking no longer exists.");
    rpcResult = { data: null, error: { code: "XX000", message: "secret internals" } };
    await expect(moveBooking(INPUT)).rejects.toThrow("The booking could not be moved. Reload the page and try again.");
  });

  it("a result it cannot read is an error", async () => {
    rpcResult = { data: { ...RAW, new_pickup_date: null }, error: null };
    const { moveBooking } = await import("./move");
    await expect(moveBooking(INPUT)).rejects.toThrow(/new_pickup_date/);
  });
});

describe("getMoveAvailability", () => {
  it("asks for this booking's range and marks each day", async () => {
    rpcResult = {
      data: [
        { day: "2026-12-10", total: 6, committed: 0, blocked: false, is_past: true, too_far: false },
        { day: "2026-12-11", total: 6, committed: 1, blocked: false, is_past: false, too_far: false },
        { day: "2026-12-12", total: 6, committed: 5, blocked: false, is_past: false, too_far: false },
        { day: "2026-12-13", total: 6, committed: 0, blocked: true, is_past: false, too_far: false },
        { day: "2026-12-14", total: 6, committed: 6, blocked: false, is_past: false, too_far: false },
        { day: "2027-06-09", total: 6, committed: 0, blocked: false, is_past: false, too_far: true },
      ],
      error: null,
    };
    const { getMoveAvailability } = await import("./move");
    const days = await getMoveAvailability(BOOKING, "2026-12-01", "2026-12-31");
    expect(rpcCalls).toEqual([["booking_move_availability", { p_booking_id: BOOKING, p_from: "2026-12-01", p_to: "2026-12-31" }]]);
    expect(days.map((d) => [d.date, d.state, d.available, d.tooFar])).toEqual([
      ["2026-12-10", "past", 0, false],
      ["2026-12-11", "open", 5, false],
      ["2026-12-12", "limited", 1, false],
      ["2026-12-13", "closed", 0, false],
      ["2026-12-14", "bookedout", 0, false],
      ["2027-06-09", "open", 6, true],
    ]);
  });
  it("a reversed range never reaches the database", async () => {
    const { getMoveAvailability } = await import("./move");
    await expect(getMoveAvailability(BOOKING, "2026-12-31", "2026-12-01")).rejects.toThrow();
    expect(rpcCalls).toHaveLength(0);
  });
});

describe("listBookingMoves", () => {
  it("reads this booking's moves newest first, with who moved it", async () => {
    tableRows = [
      {
        id: "m2",
        old_delivery_date: "2026-12-17",
        old_pickup_date: "2026-12-24",
        new_delivery_date: "2026-12-18",
        new_pickup_date: "2026-12-25",
        reason: "Rain",
        notify_customer: false,
        change_request_id: CR,
        cleared_driver_id: "d1",
        released_dumpster_id: null,
        moved_at: "2026-12-10T15:00:00Z",
        mover: { full_name: "Office Owner" },
      },
    ];
    const { listBookingMoves } = await import("./move");
    const rows = await listBookingMoves(BOOKING);
    expect(tableCalls[0]).toEqual(["from", "booking_moves"]);
    expect(tableCalls).toContainEqual(["eq", "booking_id", BOOKING]);
    expect(tableCalls).toContainEqual(["order", "moved_at", { ascending: false }]);
    expect(rows).toEqual([
      {
        id: "m2",
        oldDeliveryDate: "2026-12-17",
        oldPickupDate: "2026-12-24",
        newDeliveryDate: "2026-12-18",
        newPickupDate: "2026-12-25",
        reason: "Rain",
        notifyCustomer: false,
        fromChangeRequest: true,
        driverRemoved: true,
        unitReleased: false,
        movedByName: "Office Owner",
        movedAt: "2026-12-10T15:00:00Z",
      },
    ]);
  });
});

describe("getDriverName", () => {
  it("reads the driver's name with the staff session", async () => {
    tableRows = [{ full_name: "Marcus Test" }];
    const { getDriverName } = await import("./move");
    expect(await getDriverName("d1")).toBe("Marcus Test");
    expect(assertStaff).toHaveBeenCalled();
    expect(tableCalls).toEqual([["from", "drivers"], ["select", "full_name"], ["eq", "id", "d1"]]);
  });
  it("no row: null", async () => {
    const { getDriverName } = await import("./move");
    expect(await getDriverName("d1")).toBeNull();
  });
});
