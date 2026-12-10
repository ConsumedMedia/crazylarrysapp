/**
 * Move actions: the customer message goes out only after a real move (not a
 * repeat) with "Notify the customer" on, using the saved move's dates; the
 * pages that show the date are revalidated; refusals reach the screen.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MoveResult } from "@/lib/bookings/move-shared";

const BOOKING = "00000000-0000-0000-0000-0000000000b2";
const KEY = "00000000-0000-0000-0000-0000000000a1";
const CR = "00000000-0000-0000-0000-0000000000c3";
const RESULT: MoveResult = {
  moveId: "m1",
  bookingId: BOOKING,
  replayed: false,
  oldDeliveryDate: "2026-12-14",
  oldPickupDate: "2026-12-21",
  newDeliveryDate: "2026-12-17",
  newPickupDate: "2026-12-24",
  rentalDays: 7,
  notifyCustomer: true,
  changeRequestId: null,
  clearedDriverId: null,
  releasedDumpsterId: null,
  livePayLink: false,
};

const revalidatePath = vi.fn();
const moveBooking = vi.fn();
const getMoveAvailability = vi.fn();
const notifyBookingMoved = vi.fn(async (m: unknown) => (void m, { sent: true, outcomes: [] }));

vi.mock("next/cache", () => ({ revalidatePath: (p: string) => revalidatePath(p) }));
vi.mock("@/lib/auth/requireStaff", () => ({ NotAuthorizedError: class NotAuthorizedError extends Error {} }));
vi.mock("@/lib/bookings/move", async () => {
  class MoveError extends Error {}
  return { MoveError, moveBooking: (i: unknown) => moveBooking(i), getMoveAvailability: (...a: unknown[]) => getMoveAvailability(...a) };
});
vi.mock("@/lib/notifications/notify", () => ({ notifyBookingMoved: (m: unknown) => notifyBookingMoved(m) }));

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}
const MOVE_FORM = { id: BOOKING, newDeliveryDate: "2026-12-17", expectedDeliveryDate: "2026-12-14", reason: "  Customer asked  ", requestKey: KEY, notify: "on" };

beforeEach(() => {
  revalidatePath.mockClear();
  moveBooking.mockReset();
  moveBooking.mockResolvedValue(RESULT);
  notifyBookingMoved.mockClear();
  getMoveAvailability.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("moveBookingAction", () => {
  it("moves, then sends the message with the saved move's dates; revalidates every page that shows the date", async () => {
    const { moveBookingAction } = await import("./move-actions");
    const s = await moveBookingAction({ ok: false }, form(MOVE_FORM));
    expect(moveBooking).toHaveBeenCalledWith({
      bookingId: BOOKING,
      newDeliveryDate: "2026-12-17",
      expectedDeliveryDate: "2026-12-14",
      reason: "Customer asked",
      notifyCustomer: true,
      requestKey: KEY,
    });
    expect(notifyBookingMoved).toHaveBeenCalledWith(RESULT);
    expect(s).toEqual({ ok: true, result: RESULT, notice: { sent: true, outcomes: [] } });
    expect(revalidatePath.mock.calls.map((c) => c[0]).sort()).toEqual(["/bookings", `/bookings/${BOOKING}`, "/dispatch", "/requests", "/schedule"]);
  });

  it("Notify off: nothing sent; the database is told so", async () => {
    moveBooking.mockResolvedValue({ ...RESULT, notifyCustomer: false });
    const { moveBookingAction } = await import("./move-actions");
    const { notify: _n, ...rest } = MOVE_FORM;
    void _n;
    const s = await moveBookingAction({ ok: false }, form(rest));
    expect(moveBooking.mock.calls[0][0]).toMatchObject({ notifyCustomer: false });
    expect(notifyBookingMoved).not.toHaveBeenCalled();
    expect(s.notice).toBeNull();
  });

  it("the move's own notify choice decides, not the form (a repeat keeps the first choice)", async () => {
    moveBooking.mockResolvedValue({ ...RESULT, notifyCustomer: false });
    const { moveBookingAction } = await import("./move-actions");
    await moveBookingAction({ ok: false }, form(MOVE_FORM));
    expect(notifyBookingMoved).not.toHaveBeenCalled();
  });

  it("a repeat of the same request sends nothing again", async () => {
    moveBooking.mockResolvedValue({ ...RESULT, replayed: true });
    const { moveBookingAction } = await import("./move-actions");
    const s = await moveBookingAction({ ok: false }, form(MOVE_FORM));
    expect(notifyBookingMoved).not.toHaveBeenCalled();
    expect(s).toMatchObject({ ok: true, notice: null });
  });

  it("no reason, or a bad id or date: refused before the database", async () => {
    const { moveBookingAction } = await import("./move-actions");
    expect((await moveBookingAction({ ok: false }, form({ ...MOVE_FORM, reason: "  " }))).error).toBe("Give a reason for the move.");
    expect((await moveBookingAction({ ok: false }, form({ ...MOVE_FORM, id: "../x" }))).error).toBe("Unknown booking.");
    expect((await moveBookingAction({ ok: false }, form({ ...MOVE_FORM, newDeliveryDate: "" }))).error).toBe("Pick a new delivery date.");
    expect(moveBooking).not.toHaveBeenCalled();
  });

  it("a refusal reaches the screen; nothing sent, nothing revalidated", async () => {
    const { MoveError } = await import("@/lib/bookings/move");
    moveBooking.mockRejectedValue(new MoveError("A driver is assigned to this job. Unassign it in Dispatch first."));
    const { moveBookingAction } = await import("./move-actions");
    const s = await moveBookingAction({ ok: false }, form(MOVE_FORM));
    expect(s).toEqual({ ok: false, error: "A driver is assigned to this job. Unassign it in Dispatch first." });
    expect(notifyBookingMoved).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("an unknown error: generic message that says to check whether it moved", async () => {
    moveBooking.mockRejectedValue(new Error("socket hang up"));
    const { moveBookingAction } = await import("./move-actions");
    expect((await moveBookingAction({ ok: false }, form(MOVE_FORM))).error).toBe("Something went wrong. Reload the booking to see whether it moved.");
  });
});

describe("approveAndMoveAction", () => {
  const APPROVE = { requestId: CR, bookingId: BOOKING, newDeliveryDate: "2026-12-17", expectedDeliveryDate: "2026-12-14", requestKey: KEY, staffResponse: "See you then", notify: "on" };

  it("moves with the request id, its reply and the staff-only reason; sends the message", async () => {
    moveBooking.mockResolvedValue({ ...RESULT, changeRequestId: CR });
    const { approveAndMoveAction } = await import("./move-actions");
    const s = await approveAndMoveAction({ ok: false }, form(APPROVE));
    expect(moveBooking).toHaveBeenCalledWith({
      bookingId: BOOKING,
      newDeliveryDate: "2026-12-17",
      expectedDeliveryDate: "2026-12-14",
      reason: "Customer asked for this date (change request approved).",
      notifyCustomer: true,
      requestKey: KEY,
      changeRequestId: CR,
      requestResponse: "See you then",
    });
    expect(notifyBookingMoved).toHaveBeenCalledTimes(1);
    expect(s.ok).toBe(true);
    expect(revalidatePath.mock.calls.map((c) => c[0])).toContain("/requests");
  });

  it("a request with no new delivery date is refused", async () => {
    const { approveAndMoveAction } = await import("./move-actions");
    expect((await approveAndMoveAction({ ok: false }, form({ ...APPROVE, newDeliveryDate: "" }))).error).toBe("This request has no new delivery date.");
    expect((await approveAndMoveAction({ ok: false }, form({ ...APPROVE, requestId: "x" }))).error).toBe("Unknown request.");
    expect(moveBooking).not.toHaveBeenCalled();
  });
});

describe("moveAvailabilityAction", () => {
  it("returns the days, or a readable error", async () => {
    getMoveAvailability.mockResolvedValue([{ date: "2026-12-17" }]);
    const { moveAvailabilityAction } = await import("./move-actions");
    expect(await moveAvailabilityAction(BOOKING, "2026-12-01", "2026-12-31")).toEqual({ ok: true, days: [{ date: "2026-12-17" }] });
    expect(getMoveAvailability).toHaveBeenCalledWith(BOOKING, "2026-12-01", "2026-12-31");
    getMoveAvailability.mockRejectedValue(new Error("boom"));
    expect(await moveAvailabilityAction(BOOKING, "2026-12-01", "2026-12-31")).toEqual({ ok: false, error: "Could not load the calendar. Try again." });
    expect(await moveAvailabilityAction("../x", "2026-12-01", "2026-12-31")).toEqual({ ok: false, error: "Unknown booking." });
  });
});
