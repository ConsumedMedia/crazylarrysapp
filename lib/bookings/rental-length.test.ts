/**
 * The rental-length rules on their own, and the library-level guard in both
 * staff create paths (a second line behind the server actions): 5 or 7 only,
 * refused before any database call.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const rpc = vi.fn();
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ rpc }) }));
vi.mock("@/lib/auth/requireStaff", () => ({ assertStaff: async () => {} }));
vi.mock("@/lib/bookings/cutoff", () => ({
  getDeliveryFloor: async () => null,
  isClosedByCutoff: () => false,
  payLinkCutoffMessage: () => "",
}));
vi.mock("@/lib/notifications/notify", () => ({ notifyPayLink: async () => [] }));

import {
  defaultRentalKind,
  parseStaffRentalDays,
  recheckDeliveryDate,
  STAFF_RENTAL_DAYS,
} from "./rental-length";
import { staffCreateBooking } from "./staff-create";
import { createPayLinkBooking } from "@/lib/pay-links/staff";

beforeEach(() => rpc.mockReset());

describe("parseStaffRentalDays", () => {
  it("accepts exactly 5 and 7", () => {
    expect(parseStaffRentalDays("5")).toBe(5);
    expect(parseStaffRentalDays("7")).toBe(7);
    expect(parseStaffRentalDays(5)).toBe(5);
    expect(parseStaffRentalDays(7)).toBe(7);
  });
  it.each([null, undefined, "", "6", 6, "0", "1", "60", 60, "7.0", 7.0001, " 7", "7 ", "07", "5e0", "seven", true, {}])(
    "refuses %j",
    (v) => expect(parseStaffRentalDays(v)).toBeNull(),
  );
  it("the two lengths are 5 and 7", () => expect(STAFF_RENTAL_DAYS).toEqual({ homeowner: 5, contractor: 7 }));
});

describe("defaultRentalKind", () => {
  it("contractor contact → contractor; anyone else or nobody → homeowner", () => {
    expect(defaultRentalKind({ contractor: { company: "K", role: null, notes: [] } })).toBe("contractor");
    expect(defaultRentalKind({})).toBe("homeowner");
    expect(defaultRentalKind(null)).toBe("homeowner");
  });
});

describe("recheckDeliveryDate", () => {
  const answer = (state: string, date = "2027-03-01") =>
    (async () => ({ ok: true, json: async () => ({ days: [{ date, state }] }) })) as unknown as typeof fetch;
  it("open and limited fit", async () => {
    expect(await recheckDeliveryDate("15yd", "2027-03-01", 7, answer("open"))).toEqual({ ok: true });
    expect(await recheckDeliveryDate("15yd", "2027-03-01", 7, answer("limited"))).toEqual({ ok: true });
  });
  it.each(["bookedout", "closed", "past"])("%s doesn't", async (s) => {
    expect((await recheckDeliveryDate("15yd", "2027-03-01", 7, answer(s))).ok).toBe(false);
  });
  it("the day missing from the answer doesn't fit", async () => {
    expect((await recheckDeliveryDate("15yd", "2027-03-01", 7, answer("open", "2027-03-02"))).ok).toBe(false);
  });
  it("an HTTP error or a thrown fetch doesn't fit", async () => {
    const bad = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const boom = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect((await recheckDeliveryDate("15yd", "2027-03-01", 7, bad)).ok).toBe(false);
    expect((await recheckDeliveryDate("15yd", "2027-03-01", 7, boom)).ok).toBe(false);
  });
  it("asks for that one day with the new length", async () => {
    const f = vi.fn(answer("open"));
    await recheckDeliveryDate("20yd", "2027-03-01", 7, f as unknown as typeof fetch);
    expect(f.mock.calls[0][0]).toBe("/api/availability?size=20yd&from=2027-03-01&to=2027-03-01&rentalDays=7");
  });
});

const far = () => new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
const input = (rentalDays: number | undefined) => ({
  size: "15yd" as const,
  deliveryDate: far(),
  rentalDays,
  street: "1 Test St",
  city: "Columbus",
  state: "OH",
  zip: "43004",
  contactName: "Pat",
  contactEmail: "pat@crazylarrys.test",
});

describe("library guard in both staff create paths", () => {
  for (const bad of [undefined, 1, 6, 8, 60]) {
    it(`rentalDays ${bad}: refused before the database`, async () => {
      await expect(staffCreateBooking(input(bad))).rejects.toMatchObject({ code: "bad_rental" });
      await expect(createPayLinkBooking(input(bad))).rejects.toMatchObject({ code: "bad_rental" });
      expect(rpc).not.toHaveBeenCalled();
    });
  }
  for (const ok of [5, 7]) {
    it(`rentalDays ${ok}: p_rental_days ${ok} reaches both RPCs`, async () => {
      rpc.mockResolvedValueOnce({ data: "bk-1", error: null });
      await staffCreateBooking(input(ok));
      rpc.mockResolvedValueOnce({ data: [{ booking_id: "bk-2", token: "t".repeat(43) }], error: null });
      await createPayLinkBooking(input(ok));
      expect(rpc.mock.calls[0][0]).toBe("staff_create_booking");
      expect(rpc.mock.calls[0][1]).toMatchObject({ p_rental_days: ok });
      expect(rpc.mock.calls[1][0]).toBe("staff_create_pay_link_booking");
      expect(rpc.mock.calls[1][1]).toMatchObject({ p_rental_days: ok });
      for (const [, params] of rpc.mock.calls) expect(Object.keys(params as object)).not.toContain("p_pickup_date");
    });
  }
});
