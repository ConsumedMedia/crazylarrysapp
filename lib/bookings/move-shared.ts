/**
 * Moving a booking (new delivery date, pickup moved with it): the rules and
 * wording the Move panel, the server action and the tests share. Client-safe:
 * no database, no clock (callers pass the yard's today).
 *
 * The database function staff_move_booking (migration 20261210000000) applies
 * every rule again under its locks; these are only so staff see the answer
 * before they press Confirm.
 */
import { addDays } from "@/lib/availability/dates";

/** The furthest new delivery date: the yard's today + this many days. */
export const MOVE_MAX_DAYS_AHEAD = 180;
export const MOVE_REASON_MAX = 500;
export const MOVE_RESPONSE_MAX = 1000;

export const DRIVER_ASSIGNED_MESSAGE = "A driver is assigned to this job. Unassign it in Dispatch first.";
export const NOT_CONFIRMED_MESSAGE = "Only a confirmed booking that has not been delivered can be moved.";
export const DELIVERED_MESSAGE = "This booking has already been delivered.";
/** The reason recorded for an approved change request (staff-only, never sent). */
export const CHANGE_REQUEST_REASON = "Customer asked for this date (change request approved).";
export const JOBS_UNEXPECTED_MESSAGE = "This booking's delivery job needs a look in Dispatch before it can be moved.";
export const PAST_DATE_MESSAGE = "The new delivery date must be today or later.";
/** The review step's warning for a move onto the yard's today. */
export const SAME_DAY_MOVE_MESSAGE = "Delivery is TODAY. The job will be Unassigned: assign a driver in Dispatch now.";
/** The staff result line after a move onto the yard's today. */
export const SAME_DAY_MOVED_MESSAGE = "Delivery is TODAY and the job is Unassigned: assign a driver in Dispatch now.";

/** What staff_move_booking returns (camel-cased). */
export interface MoveResult {
  moveId: string;
  bookingId: string;
  replayed: boolean;
  oldDeliveryDate: string;
  oldPickupDate: string;
  newDeliveryDate: string;
  newPickupDate: string;
  rentalDays: number;
  notifyCustomer: boolean;
  changeRequestId: string | null;
  clearedDriverId: string | null;
  releasedDumpsterId: string | null;
  livePayLink: boolean;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
export const isYmd = (s: unknown): s is string => typeof s === "string" && YMD.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** Reads the function's jsonb result; anything unexpected is an error, never a guess. */
export function parseMoveResult(raw: unknown): MoveResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof r[k] !== "string") throw new Error(`move result: ${k} missing`);
    return r[k] as string;
  };
  const date = (k: string) => {
    const v = str(k);
    if (!isYmd(v)) throw new Error(`move result: ${k} is not a date`);
    return v;
  };
  const optStr = (k: string) => (r[k] === null || r[k] === undefined ? null : str(k));
  const bool = (k: string) => {
    if (typeof r[k] !== "boolean") throw new Error(`move result: ${k} missing`);
    return r[k] as boolean;
  };
  if (typeof r.rental_days !== "number") throw new Error("move result: rental_days missing");
  return {
    moveId: str("move_id"),
    bookingId: str("booking_id"),
    replayed: bool("replayed"),
    oldDeliveryDate: date("old_delivery_date"),
    oldPickupDate: date("old_pickup_date"),
    newDeliveryDate: date("new_delivery_date"),
    newPickupDate: date("new_pickup_date"),
    rentalDays: r.rental_days,
    notifyCustomer: bool("notify_customer"),
    changeRequestId: optStr("change_request_id"),
    clearedDriverId: optStr("cleared_driver_id"),
    releasedDumpsterId: optStr("released_dumpster_id"),
    livePayLink: bool("live_pay_link"),
  };
}

/** Days from delivery to pickup (5 or 7 on staff bookings). */
export function rentalDaysOf(deliveryDate: string, pickupDate: string): number {
  return Math.round((Date.parse(`${pickupDate}T00:00:00Z`) - Date.parse(`${deliveryDate}T00:00:00Z`)) / 86_400_000);
}

/** The pickup a move to `newDeliveryDate` gives: the rental length is kept. */
export function movedPickup(deliveryDate: string, pickupDate: string, newDeliveryDate: string): string {
  return addDays(newDeliveryDate, rentalDaysOf(deliveryDate, pickupDate));
}

export interface MovableInput {
  status: string;
  deliveryDate: string;
  pickupDate: string | null;
  jobs: Array<{ type: string; status: string; driver_id: string | null }>;
}

export type Movability = { movable: true } | { movable: false; reason: string };

/** Can this booking be moved now? Same rules, same order, as staff_move_booking. */
export function movability(b: MovableInput, today: string): Movability {
  if (b.status !== "confirmed" || !b.pickupDate) return { movable: false, reason: NOT_CONFIRMED_MESSAGE };
  const deliveries = b.jobs.filter((j) => j.type === "delivery");
  if (deliveries.some((j) => j.status === "completed")) return { movable: false, reason: DELIVERED_MESSAGE };
  const open = deliveries.filter((j) => j.status === "unassigned" || j.status === "assigned");
  if (open.length !== 1) return { movable: false, reason: JOBS_UNEXPECTED_MESSAGE };
  if (b.deliveryDate <= today && (open[0].driver_id !== null || open[0].status === "assigned")) {
    return { movable: false, reason: DRIVER_ASSIGNED_MESSAGE };
  }
  return { movable: true };
}

/** A problem with the picked date, or null. Today (the yard's day) .. today + 180; not the current date. */
export function newDateProblem(newDeliveryDate: string, currentDeliveryDate: string, today: string): string | null {
  if (!isYmd(newDeliveryDate)) return "Pick a new delivery date.";
  if (newDeliveryDate === currentDeliveryDate) return "That is already the delivery date.";
  if (newDeliveryDate < today) return PAST_DATE_MESSAGE;
  if (newDeliveryDate > addDays(today, MOVE_MAX_DAYS_AHEAD)) return `The new delivery date can be at most ${MOVE_MAX_DAYS_AHEAD} days from today.`;
  return null;
}

/** A reason problem, or null. Trimmed, 1..500 characters. */
export function reasonProblem(reason: string): string | null {
  const r = reason.trim();
  if (!r) return "Give a reason for the move.";
  if (r.length > MOVE_REASON_MAX) return `Keep the reason to ${MOVE_REASON_MAX} characters.`;
  return null;
}

/** "Mon, Dec 21" for a yyyy-mm-dd (UTC, so the date never shifts). */
export function moveDate(ymd: string): string {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

/** "Thu, Dec 17 (today)" when the date is the yard's today, else "Thu, Dec 17". */
export function moveDateLabel(ymd: string, today: string | null | undefined): string {
  return ymd === today ? `${moveDate(ymd)} (today)` : moveDate(ymd);
}

/**
 * The staff result lines about the booking itself (the customer lines come
 * from the notice). Pass the yard's today to flag a move onto today.
 */
export function moveResultLines(
  r: MoveResult,
  names: { driverName?: string | null; unitNumber?: string | null } = {},
  today?: string | null,
): string[] {
  const lines = [
    r.replayed
      ? `Already moved: this was a repeat of the same request. Delivery ${moveDateLabel(r.newDeliveryDate, today)}, pickup ${moveDate(r.newPickupDate)}.`
      : `Moved. Delivery ${moveDate(r.oldDeliveryDate)} → ${moveDateLabel(r.newDeliveryDate, today)}, pickup ${moveDate(r.oldPickupDate)} → ${moveDate(r.newPickupDate)} (${r.rentalDays}-day rental kept).`,
  ];
  // A same-day job has no driver; nobody goes out unless staff assign one now.
  if (today && r.newDeliveryDate === today) lines.push(SAME_DAY_MOVED_MESSAGE);
  if (!r.replayed && r.clearedDriverId) lines.push(`${names.driverName ?? "The driver"} was removed from the delivery job. It is Unassigned in Dispatch.`);
  if (!r.replayed && r.releasedDumpsterId) lines.push(`Unit ${names.unitNumber ?? ""}`.trimEnd() + " was released back to the yard.");
  if (!r.replayed && r.changeRequestId) lines.push("The customer's change request was approved.");
  if (r.livePayLink) lines.push("A pay link is live: the pay page and reminders now show the new dates, but texts and emails already sent show the old date.");
  return lines;
}

export interface MoveReviewInput {
  deliveryDate: string;
  pickupDate: string;
  newDeliveryDate: string;
  /** The yard's today: a move onto it gets the same-day warning. */
  today: string;
  /** The delivery job has a driver (only possible here when delivery is after today). */
  hasDriver: boolean;
  driverName: string | null;
  /** The unit reserved for this booking, released by the move. */
  unitNumber: string | null;
  notify: boolean;
  livePayLink: boolean;
  /** The booking's QuickBooks invoice, if one exists. */
  invoiceId: string | null;
}

/** What the review step tells staff before Confirm: what changes, then what doesn't follow. */
export function moveReview(i: MoveReviewInput): { changes: string[]; warnings: string[] } {
  const newPickup = movedPickup(i.deliveryDate, i.pickupDate, i.newDeliveryDate);
  const changes = [
    `Delivery: ${moveDate(i.deliveryDate)} → ${moveDateLabel(i.newDeliveryDate, i.today)}`,
    `Pickup: ${moveDate(i.pickupDate)} → ${moveDate(newPickup)} (${rentalDaysOf(i.deliveryDate, i.pickupDate)}-day rental kept)`,
  ];
  if (i.hasDriver) changes.push(`${i.driverName ?? "The assigned driver"} will be removed from the delivery job. It goes back to Unassigned in Dispatch.`);
  if (i.unitNumber) changes.push(`Unit ${i.unitNumber} will be released back to the yard.`);
  changes.push(
    i.notify
      ? "The customer gets an email with the new dates, and a text if they agreed to texts."
      : "The customer won't be told: Notify the customer is off.",
  );
  changes.push("Price and payment don't change.");
  const warnings: string[] = [];
  // First, so it is the first warning staff read before Confirm.
  if (i.newDeliveryDate === i.today) warnings.push(SAME_DAY_MOVE_MESSAGE);
  if (i.livePayLink) {
    warnings.push(
      "A pay link is live. It stays live, and the pay page and its reminders will show the new dates, but the texts and emails already sent show the old delivery date.",
    );
  }
  if (i.invoiceId) {
    warnings.push(`QuickBooks invoice ${i.invoiceId} is not changed: its text still shows the old delivery date (${moveDate(i.deliveryDate)}).`);
  }
  return { changes, warnings };
}
