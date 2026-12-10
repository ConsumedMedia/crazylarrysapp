/**
 * Moving a booking: the database calls, made with the signed-in staff
 * member's session (never the service role), so staff_move_booking and
 * booking_move_availability check is_staff() themselves.
 *
 * Price, payment and the QuickBooks invoice are never touched here.
 */
import "server-only";
import { createClient } from "@/lib/supabase/server";
import { assertStaff } from "@/lib/auth/requireStaff";
import { deriveDay } from "@/lib/availability/compute";
import type { AvailabilityDay } from "@/lib/availability/types";
import {
  DRIVER_ASSIGNED_MESSAGE,
  isUuid,
  isYmd,
  MOVE_RESPONSE_MAX,
  parseMoveResult,
  type MoveResult,
} from "./move-shared";

export class MoveError extends Error {
  code: string;
  constructor(message: string, code = "error") {
    super(message);
    this.name = "MoveError";
    this.code = code;
  }
}

/** What staff see for each refusal hint the database raises. */
export const MOVE_HINT_MESSAGES: Record<string, string> = {
  bad_reason: "Give a reason for the move (up to 500 characters).",
  request_key_reused: "That move was already used for a different date. Reload the page and try again.",
  booking_changed: "This booking was just changed by someone else. Reload the page and try again.",
  not_movable: "Only a confirmed booking that has not been delivered can be moved.",
  delivered: "This booking has already been delivered.",
  jobs_unexpected: "This booking's delivery job needs a look in Dispatch before it can be moved.",
  same_date: "That is already the delivery date.",
  driver_assigned: DRIVER_ASSIGNED_MESSAGE,
  past_date: "The new delivery date must be tomorrow or later.",
  too_far: "The new delivery date can be at most 180 days from today.",
  blocked: "That day is closed for deliveries of this size. Pick another date.",
  unavailable: "No units of this size are free for the whole rental from that day. Pick another date.",
  request_mismatch: "That change request doesn't match this booking or date.",
  request_resolved: "That request was already resolved.",
};

interface RpcError {
  code?: string | null;
  message: string;
  hint?: string | null;
}

/** Turns a database refusal into a MoveError staff can read. Unknown errors keep a generic message. */
export function moveErrorFrom(e: RpcError): MoveError {
  if (e.hint && MOVE_HINT_MESSAGES[e.hint]) {
    // A unit out on a job is also not_movable, with its own wording.
    const msg = e.hint === "not_movable" && /out on a job/.test(e.message) ? "The unit on this booking is out on a job. Sort it out in Dispatch first." : MOVE_HINT_MESSAGES[e.hint];
    return new MoveError(msg, e.hint);
  }
  if (e.code === "42501") return new MoveError("Only staff can move bookings.", "forbidden");
  if (e.code === "P0002") return new MoveError("That booking no longer exists.", "not_found");
  return new MoveError("The booking could not be moved. Reload the page and try again.", e.code ?? "rpc_failed");
}

export interface MoveInput {
  bookingId: string;
  newDeliveryDate: string;
  /** The delivery date staff saw; the database refuses if it has changed since. */
  expectedDeliveryDate: string;
  reason: string;
  notifyCustomer: boolean;
  /** One per review step: a repeat with the same key returns the first move. */
  requestKey: string;
  changeRequestId?: string | null;
  requestResponse?: string | null;
}

export async function moveBooking(input: MoveInput): Promise<MoveResult> {
  await assertStaff();
  if (!isUuid(input.bookingId)) throw new MoveError("Unknown booking.", "bad_input");
  if (!isUuid(input.requestKey)) throw new MoveError("Reload the page and try again.", "bad_input");
  if (!isYmd(input.newDeliveryDate)) throw new MoveError("Pick a new delivery date.", "bad_input");
  if (!isYmd(input.expectedDeliveryDate)) throw new MoveError("Reload the page and try again.", "bad_input");
  if (input.changeRequestId != null && !isUuid(input.changeRequestId)) throw new MoveError("Unknown change request.", "bad_input");
  const response = (input.requestResponse ?? "").trim();
  if (response.length > MOVE_RESPONSE_MAX) throw new MoveError(`Keep the reply to ${MOVE_RESPONSE_MAX} characters.`, "bad_input");

  const supabase = createClient();
  const { data, error } = await supabase.rpc("staff_move_booking", {
    p_booking_id: input.bookingId,
    p_new_delivery_date: input.newDeliveryDate,
    p_expected_delivery_date: input.expectedDeliveryDate,
    p_reason: input.reason,
    p_notify_customer: input.notifyCustomer,
    p_request_key: input.requestKey,
    p_change_request_id: input.changeRequestId ?? null,
    p_request_response: response || null,
  });
  if (error) throw moveErrorFrom(error);
  return parseMoveResult(data);
}

export interface MoveCalendarDay extends AvailabilityDay {
  /** Past the 180-day limit. */
  tooFar: boolean;
}

/**
 * Days staff can move this booking to, for its own size and rental length,
 * with the booking itself left out of the counts. At most 62 days per call.
 */
export async function getMoveAvailability(bookingId: string, from: string, to: string): Promise<MoveCalendarDay[]> {
  await assertStaff();
  if (!isUuid(bookingId) || !isYmd(from) || !isYmd(to) || from > to) throw new MoveError("Bad date range.", "bad_input");
  const supabase = createClient();
  const { data, error } = await supabase.rpc("booking_move_availability", { p_booking_id: bookingId, p_from: from, p_to: to });
  if (error) throw moveErrorFrom(error);
  return ((data ?? []) as Array<{ day: string; total: number; committed: number; blocked: boolean; is_past: boolean; too_far: boolean }>).map((r) => ({
    ...deriveDay({ day: r.day, total: r.total, committed: r.committed, blocked: r.blocked, is_past: r.is_past }),
    tooFar: r.too_far === true,
  }));
}

export interface BookingMoveRow {
  id: string;
  oldDeliveryDate: string;
  oldPickupDate: string;
  newDeliveryDate: string;
  newPickupDate: string;
  reason: string;
  notifyCustomer: boolean;
  fromChangeRequest: boolean;
  driverRemoved: boolean;
  unitReleased: boolean;
  movedByName: string | null;
  movedAt: string;
}

/** Every move of this booking, newest first. Staff only (RLS). */
export async function listBookingMoves(bookingId: string): Promise<BookingMoveRow[]> {
  await assertStaff();
  const supabase = createClient();
  const { data, error } = await supabase
    .from("booking_moves")
    .select(
      "id, old_delivery_date, old_pickup_date, new_delivery_date, new_pickup_date, reason, notify_customer, change_request_id, cleared_driver_id, released_dumpster_id, moved_at, mover:profiles!moved_by(full_name)",
    )
    .eq("booking_id", bookingId)
    .order("moved_at", { ascending: false });
  if (error) throw new Error(`listBookingMoves: ${error.message}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: r.id as string,
    oldDeliveryDate: r.old_delivery_date as string,
    oldPickupDate: r.old_pickup_date as string,
    newDeliveryDate: r.new_delivery_date as string,
    newPickupDate: r.new_pickup_date as string,
    reason: r.reason as string,
    notifyCustomer: r.notify_customer === true,
    fromChangeRequest: r.change_request_id != null,
    driverRemoved: r.cleared_driver_id != null,
    unitReleased: r.released_dumpster_id != null,
    movedByName: ((r.mover as { full_name?: string } | null)?.full_name ?? null) || null,
    movedAt: r.moved_at as string,
  }));
}

/** A driver's name for the review step (staff read drivers through RLS). */
export async function getDriverName(driverId: string): Promise<string | null> {
  await assertStaff();
  const supabase = createClient();
  const { data } = await supabase.from("drivers").select("full_name").eq("id", driverId).maybeSingle();
  return ((data as { full_name?: string } | null)?.full_name ?? null) || null;
}
