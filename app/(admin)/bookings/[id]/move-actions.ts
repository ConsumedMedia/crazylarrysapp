"use server";

import { revalidatePath } from "next/cache";
import { NotAuthorizedError } from "@/lib/auth/requireStaff";
import { getMoveAvailability, moveBooking, MoveError, type MoveCalendarDay } from "@/lib/bookings/move";
import { CHANGE_REQUEST_REASON, isUuid, isYmd, reasonProblem, type MoveResult } from "@/lib/bookings/move-shared";
import { notifyBookingMoved, type BookingMovedNotice } from "@/lib/notifications/notify";

export interface MoveState {
  ok: boolean;
  error?: string;
  result?: MoveResult;
  /**
   * What happened to the customer message. null: none was due (staff left
   * "Notify the customer" off, or this was a repeat of a move already made).
   */
  notice?: BookingMovedNotice | null;
}

function revalidateMoved(bookingId: string) {
  revalidatePath(`/bookings/${bookingId}`);
  revalidatePath("/bookings");
  revalidatePath("/requests");
  revalidatePath("/dispatch");
  revalidatePath("/schedule");
}

async function runMove(fields: {
  bookingId: string;
  newDeliveryDate: string;
  expectedDeliveryDate: string;
  reason: string;
  notifyCustomer: boolean;
  requestKey: string;
  changeRequestId?: string | null;
  requestResponse?: string | null;
}): Promise<MoveState> {
  try {
    const result = await moveBooking(fields);
    revalidateMoved(result.bookingId);
    // A repeat of the same request already sent (or skipped) its message.
    const notice = !result.replayed && result.notifyCustomer ? await notifyBookingMoved(result) : null;
    return { ok: true, result, notice };
  } catch (e) {
    if (e instanceof MoveError || e instanceof NotAuthorizedError) return { ok: false, error: e.message };
    console.error("[move booking] failed:", e instanceof Error ? e.message : String(e));
    return { ok: false, error: "Something went wrong. Reload the booking to see whether it moved." };
  }
}

/** Move from the booking page: the review step posts here once, with its own request key. */
export async function moveBookingAction(_prev: MoveState, formData: FormData): Promise<MoveState> {
  const bookingId = String(formData.get("id") ?? "");
  const newDeliveryDate = String(formData.get("newDeliveryDate") ?? "");
  const expectedDeliveryDate = String(formData.get("expectedDeliveryDate") ?? "");
  const reason = String(formData.get("reason") ?? "");
  const requestKey = String(formData.get("requestKey") ?? "");
  if (!isUuid(bookingId)) return { ok: false, error: "Unknown booking." };
  if (!isYmd(newDeliveryDate)) return { ok: false, error: "Pick a new delivery date." };
  const bad = reasonProblem(reason);
  if (bad) return { ok: false, error: bad };
  return runMove({
    bookingId,
    newDeliveryDate,
    expectedDeliveryDate,
    reason: reason.trim(),
    notifyCustomer: formData.get("notify") === "on",
    requestKey,
  });
}

/** "Approve and move": approves the change request and moves the booking in one database call. */
export async function approveAndMoveAction(_prev: MoveState, formData: FormData): Promise<MoveState> {
  const changeRequestId = String(formData.get("requestId") ?? "");
  const bookingId = String(formData.get("bookingId") ?? "");
  const newDeliveryDate = String(formData.get("newDeliveryDate") ?? "");
  if (!isUuid(bookingId) || !isUuid(changeRequestId)) return { ok: false, error: "Unknown request." };
  if (!isYmd(newDeliveryDate)) return { ok: false, error: "This request has no new delivery date." };
  return runMove({
    bookingId,
    newDeliveryDate,
    expectedDeliveryDate: String(formData.get("expectedDeliveryDate") ?? ""),
    reason: CHANGE_REQUEST_REASON,
    notifyCustomer: formData.get("notify") === "on",
    requestKey: String(formData.get("requestKey") ?? ""),
    changeRequestId,
    requestResponse: String(formData.get("staffResponse") ?? ""),
  });
}

export type MoveCalendarResult = { ok: true; days: MoveCalendarDay[] } | { ok: false; error: string };

/** The Move panel's calendar: one month (at most 62 days) at a time. */
export async function moveAvailabilityAction(bookingId: string, from: string, to: string): Promise<MoveCalendarResult> {
  if (!isUuid(bookingId) || !isYmd(from) || !isYmd(to)) return { ok: false, error: "Unknown booking." };
  try {
    return { ok: true, days: await getMoveAvailability(bookingId, from, to) };
  } catch (e) {
    if (e instanceof MoveError || e instanceof NotAuthorizedError) return { ok: false, error: e.message };
    console.error("[move availability] failed:", e instanceof Error ? e.message : String(e));
    return { ok: false, error: "Could not load the calendar. Try again." };
  }
}
