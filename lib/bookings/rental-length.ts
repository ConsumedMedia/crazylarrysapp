/**
 * Rental length on staff manual bookings: Homeowner (5 days to pickup) or
 * Contractor (7 days to pickup). Client-safe: the forms and the server actions
 * both use it.
 *
 * Price is NOT touched here or anywhere downstream: booking_quote ignores the
 * length, and contractor pricing is handled by staff by hand.
 */
import type { AvailabilityDay, RangeAvailability } from "@/lib/availability/types";
import type { PickedCustomer } from "@/lib/customers/search-shared";

export type RentalKind = "homeowner" | "contractor";

export const STAFF_RENTAL_DAYS: Record<RentalKind, 5 | 7> = { homeowner: 5, contractor: 7 };

export const RENTAL_KIND_LABEL: Record<RentalKind, string> = {
  homeowner: "Homeowner",
  contractor: "Contractor",
};

export const PRICE_NOT_ADJUSTED_NOTE = "Price is not adjusted for contractor days.";

export const BAD_RENTAL_DAYS_MESSAGE = "Pick Homeowner (5 days) or Contractor (7 days).";

/**
 * The only rental lengths a staff booking may carry. Anything else (missing,
 * 6, "7.0", " 7", 60) is null, so a tampered form is refused rather than
 * booked with some other length.
 */
export function parseStaffRentalDays(raw: unknown): 5 | 7 | null {
  if (raw === 5 || raw === 7) return raw;
  if (raw === "5") return 5;
  if (raw === "7") return 7;
  return null;
}

/** A contractor contact (linked to a contractor company) defaults to Contractor. */
export function defaultRentalKind(picked: Pick<PickedCustomer, "contractor"> | null): RentalKind {
  return picked?.contractor ? "contractor" : "homeowner";
}

/** Same rule as the calendar's: only an open or limited day can be picked. */
export function isPickable(day: AvailabilityDay | undefined): boolean {
  return !!day && (day.state === "open" || day.state === "limited");
}

export type RecheckResult = { ok: true } | { ok: false; message: string };

/**
 * Re-check a picked delivery date for a new rental length (one-day lookup).
 * A date that no longer fits, or a lookup that fails, is reported as not ok,
 * so the caller clears it: a clash is never kept silently. The server checks
 * again under its lock when the booking is created.
 */
export async function recheckDeliveryDate(
  size: string,
  date: string,
  rentalDays: number,
  fetchFn: typeof fetch = fetch,
): Promise<RecheckResult> {
  const label = rentalDays === STAFF_RENTAL_DAYS.contractor ? "Contractor" : "Homeowner";
  try {
    const url = `/api/availability?size=${encodeURIComponent(size)}&from=${date}&to=${date}&rentalDays=${rentalDays}`;
    const r = await fetchFn(url, { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    const body = (await r.json()) as RangeAvailability;
    const day = body.days?.find((d) => d.date === date);
    if (isPickable(day)) return { ok: true };
    return {
      ok: false,
      message: `The delivery date was cleared: it isn't available for a ${rentalDays}-day ${label} rental. Pick another date.`,
    };
  } catch {
    return {
      ok: false,
      message: `The delivery date was cleared: it couldn't be re-checked for ${rentalDays} days. Pick the date again.`,
    };
  }
}
