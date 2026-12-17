/**
 * The move rules staff see before Confirm. They must give the same answers,
 * in the same order, as staff_move_booking (which checks again under locks).
 */
import { describe, it, expect } from "vitest";
import {
  DELIVERED_MESSAGE,
  DRIVER_ASSIGNED_MESSAGE,
  JOBS_UNEXPECTED_MESSAGE,
  NOT_CONFIRMED_MESSAGE,
  movability,
  moveDate,
  moveDateLabel,
  movedPickup,
  PAST_DATE_MESSAGE,
  SAME_DAY_MOVE_MESSAGE,
  SAME_DAY_MOVED_MESSAGE,
  moveResultLines,
  newDateProblem,
  parseMoveResult,
  reasonProblem,
  rentalDaysOf,
  moveReview,
  isYmd,
  isUuid,
  type MovableInput,
  type MoveResult,
} from "./move-shared";

const TODAY = "2026-12-10";
const job = (o: Partial<MovableInput["jobs"][number]> = {}) => ({ type: "delivery", status: "unassigned", driver_id: null, ...o });
const b = (o: Partial<MovableInput> = {}): MovableInput => ({
  status: "confirmed",
  deliveryDate: "2026-12-14",
  pickupDate: "2026-12-21",
  jobs: [job()],
  ...o,
});

describe("movability", () => {
  it("a confirmed booking with one open delivery job can move", () => {
    expect(movability(b(), TODAY)).toEqual({ movable: true });
  });
  it.each(["delivered", "active", "pickup_scheduled", "returned", "overdue", "cancelled"])("%s: not movable", (status) => {
    expect(movability(b({ status }), TODAY)).toEqual({ movable: false, reason: NOT_CONFIRMED_MESSAGE });
  });
  it("no pickup date: not movable", () => {
    expect(movability(b({ pickupDate: null }), TODAY)).toEqual({ movable: false, reason: NOT_CONFIRMED_MESSAGE });
  });
  it("a completed delivery job: already delivered", () => {
    expect(movability(b({ jobs: [job({ status: "completed" })] }), TODAY)).toEqual({ movable: false, reason: DELIVERED_MESSAGE });
  });
  it("no open delivery job, or two: needs a look in Dispatch", () => {
    expect(movability(b({ jobs: [] }), TODAY).movable).toBe(false);
    expect(movability(b({ jobs: [job({ status: "cancelled" })] }), TODAY)).toEqual({ movable: false, reason: JOBS_UNEXPECTED_MESSAGE });
    expect(movability(b({ jobs: [job(), job()] }), TODAY)).toEqual({ movable: false, reason: JOBS_UNEXPECTED_MESSAGE });
  });
  it("a cancelled extra job and a pickup job don't count", () => {
    expect(movability(b({ jobs: [job({ status: "cancelled" }), job(), job({ type: "pickup" })] }), TODAY)).toEqual({ movable: true });
  });
  it("delivery today or earlier with a driver: refused with the Dispatch message", () => {
    for (const deliveryDate of ["2026-12-10", "2026-12-09"]) {
      expect(movability(b({ deliveryDate, jobs: [job({ driver_id: "d1", status: "assigned" })] }), TODAY)).toEqual({ movable: false, reason: DRIVER_ASSIGNED_MESSAGE });
      expect(movability(b({ deliveryDate, jobs: [job({ driver_id: "d1" })] }), TODAY)).toEqual({ movable: false, reason: DRIVER_ASSIGNED_MESSAGE });
      expect(movability(b({ deliveryDate, jobs: [job({ status: "assigned" })] }), TODAY)).toEqual({ movable: false, reason: DRIVER_ASSIGNED_MESSAGE });
    }
    expect(DRIVER_ASSIGNED_MESSAGE).toBe("A driver is assigned to this job. Unassign it in Dispatch first.");
  });
  it("delivery today with no driver: movable", () => {
    expect(movability(b({ deliveryDate: TODAY }), TODAY)).toEqual({ movable: true });
  });
  it("delivery tomorrow with a driver: movable (the driver is removed)", () => {
    expect(movability(b({ deliveryDate: "2026-12-11", jobs: [job({ driver_id: "d1", status: "assigned" })] }), TODAY)).toEqual({ movable: true });
  });
});

describe("newDateProblem", () => {
  it("today (the yard's day) through today + 180 are fine", () => {
    expect(newDateProblem(TODAY, "2026-12-14", TODAY)).toBeNull();
    expect(newDateProblem("2026-12-11", "2026-12-14", TODAY)).toBeNull();
    expect(newDateProblem("2027-06-08", "2026-12-14", TODAY)).toBeNull();
  });
  it("yesterday, the past and day 181 are refused", () => {
    expect(PAST_DATE_MESSAGE).toBe("The new delivery date must be today or later.");
    expect(newDateProblem("2026-12-09", "2026-12-14", TODAY)).toBe(PAST_DATE_MESSAGE);
    expect(newDateProblem("2026-12-01", "2026-12-14", TODAY)).toBe(PAST_DATE_MESSAGE);
    expect(newDateProblem("2027-06-09", "2026-12-14", TODAY)).toBe("The new delivery date can be at most 180 days from today.");
  });
  it("a booking already due earlier can move to today; one due today can't 'move' to today", () => {
    expect(newDateProblem(TODAY, "2026-12-08", TODAY)).toBeNull();
    expect(newDateProblem(TODAY, TODAY, TODAY)).toBe("That is already the delivery date.");
  });
  it("the same date, or no date", () => {
    expect(newDateProblem("2026-12-14", "2026-12-14", TODAY)).toBe("That is already the delivery date.");
    expect(newDateProblem("", "2026-12-14", TODAY)).toBe("Pick a new delivery date.");
    expect(newDateProblem("2026-02-30", "2026-12-14", TODAY)).toBe("Pick a new delivery date.");
  });
});

describe("reasonProblem", () => {
  it("required, trimmed, at most 500", () => {
    expect(reasonProblem("   ")).toBe("Give a reason for the move.");
    expect(reasonProblem(" Customer asked ")).toBeNull();
    expect(reasonProblem("x".repeat(500))).toBeNull();
    expect(reasonProblem("x".repeat(501))).toBe("Keep the reason to 500 characters.");
    expect(reasonProblem(` ${"x".repeat(500)} `)).toBeNull();
  });
});

describe("rental length", () => {
  it("is kept: 7 and 5 days, across a month and a DST change", () => {
    expect(rentalDaysOf("2026-12-14", "2026-12-21")).toBe(7);
    expect(movedPickup("2026-12-14", "2026-12-21", "2026-12-28")).toBe("2027-01-04");
    expect(movedPickup("2027-03-10", "2027-03-15", "2027-03-12")).toBe("2027-03-17");
  });
});

describe("parsing the function's result", () => {
  const RAW = {
    move_id: "m1",
    booking_id: "b1",
    replayed: false,
    old_delivery_date: "2026-12-14",
    old_pickup_date: "2026-12-21",
    new_delivery_date: "2026-12-17",
    new_pickup_date: "2026-12-24",
    rental_days: 7,
    notify_customer: true,
    change_request_id: null,
    cleared_driver_id: "d1",
    released_dumpster_id: null,
    live_pay_link: false,
  };
  it("reads every field", () => {
    expect(parseMoveResult(RAW)).toEqual({
      moveId: "m1",
      bookingId: "b1",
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
      livePayLink: false,
    });
  });
  it("a missing or malformed field is an error, never a guess", () => {
    expect(() => parseMoveResult({ ...RAW, new_pickup_date: undefined })).toThrow(/new_pickup_date/);
    expect(() => parseMoveResult({ ...RAW, new_delivery_date: "12/17/2026" })).toThrow(/not a date/);
    expect(() => parseMoveResult({ ...RAW, replayed: "no" })).toThrow(/replayed/);
    expect(() => parseMoveResult({ ...RAW, rental_days: "7" })).toThrow(/rental_days/);
    expect(() => parseMoveResult(null)).toThrow();
  });
});

describe("result lines", () => {
  const R: MoveResult = {
    moveId: "m1",
    bookingId: "b1",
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
  it("old → new for both dates and the rental length", () => {
    expect(moveResultLines(R)).toEqual(["Moved. Delivery Mon, Dec 14 → Thu, Dec 17, pickup Mon, Dec 21 → Thu, Dec 24 (7-day rental kept)."]);
  });
  it("driver removed, unit released, request approved, live pay link", () => {
    const lines = moveResultLines({ ...R, clearedDriverId: "d1", releasedDumpsterId: "u1", changeRequestId: "c1", livePayLink: true }, { driverName: "Marcus", unitNumber: "20-3" });
    expect(lines.slice(1)).toEqual([
      "Marcus was removed from the delivery job. It is Unassigned in Dispatch.",
      "Unit 20-3 was released back to the yard.",
      "The customer's change request was approved.",
      "A pay link is live: the pay page and reminders now show the new dates, but texts and emails already sent show the old date.",
    ]);
  });
  it("a repeat says it was already moved and claims nothing new", () => {
    const lines = moveResultLines({ ...R, replayed: true, clearedDriverId: "d1", releasedDumpsterId: "u1", changeRequestId: "c1" });
    expect(lines).toEqual(["Already moved: this was a repeat of the same request. Delivery Thu, Dec 17, pickup Thu, Dec 24."]);
  });
  it("dates never shift by time zone", () => {
    expect(moveDate("2027-01-01")).toBe("Fri, Jan 1");
  });
  it("a move onto today says so and tells staff to assign a driver now", () => {
    expect(SAME_DAY_MOVED_MESSAGE).toBe("Delivery is TODAY and the job is Unassigned: assign a driver in Dispatch now.");
    expect(moveResultLines({ ...R, clearedDriverId: "d1" }, { driverName: "Marcus" }, "2026-12-17")).toEqual([
      "Moved. Delivery Mon, Dec 14 → Thu, Dec 17 (today), pickup Mon, Dec 21 → Thu, Dec 24 (7-day rental kept).",
      SAME_DAY_MOVED_MESSAGE,
      "Marcus was removed from the delivery job. It is Unassigned in Dispatch.",
    ]);
    expect(moveResultLines({ ...R, replayed: true }, {}, "2026-12-17")).toEqual([
      "Already moved: this was a repeat of the same request. Delivery Thu, Dec 17 (today), pickup Thu, Dec 24.",
      SAME_DAY_MOVED_MESSAGE,
    ]);
  });
  it("a move onto another day, or no today given, has no same-day line", () => {
    expect(moveResultLines(R, {}, "2026-12-16")).toEqual(["Moved. Delivery Mon, Dec 14 → Thu, Dec 17, pickup Mon, Dec 21 → Thu, Dec 24 (7-day rental kept)."]);
    expect(moveResultLines(R)).not.toContain(SAME_DAY_MOVED_MESSAGE);
  });
  it("moveDateLabel adds (today) only on today", () => {
    expect(moveDateLabel("2026-12-17", "2026-12-17")).toBe("Thu, Dec 17 (today)");
    expect(moveDateLabel("2026-12-18", "2026-12-17")).toBe("Fri, Dec 18");
    expect(moveDateLabel("2026-12-17", null)).toBe("Thu, Dec 17");
  });
});

describe("input shapes", () => {
  it("dates and ids", () => {
    expect(isYmd("2026-12-17")).toBe(true);
    expect(isYmd("2026-13-01")).toBe(false);
    expect(isYmd("2026-12-17T00:00")).toBe(false);
    expect(isUuid("00000000-0000-0000-0000-0000000000b2")).toBe(true);
    expect(isUuid("../x")).toBe(false);
  });
});

describe("review step wording", () => {
  const BASE = {
    deliveryDate: "2026-12-14",
    pickupDate: "2026-12-19",
    newDeliveryDate: "2026-12-17",
    today: "2026-12-10",
    hasDriver: false,
    driverName: null,
    unitNumber: null,
    notify: true,
    livePayLink: false,
    invoiceId: null,
  };
  it("a move onto today: (today) on the delivery line and the same-day warning first", () => {
    expect(SAME_DAY_MOVE_MESSAGE).toBe("Delivery is TODAY. The job will be Unassigned: assign a driver in Dispatch now.");
    const r = moveReview({ ...BASE, newDeliveryDate: "2026-12-10", hasDriver: true, driverName: "Marcus", livePayLink: true });
    expect(r.changes.slice(0, 3)).toEqual([
      "Delivery: Mon, Dec 14 → Thu, Dec 10 (today)",
      "Pickup: Sat, Dec 19 → Tue, Dec 15 (5-day rental kept)",
      "Marcus will be removed from the delivery job. It goes back to Unassigned in Dispatch.",
    ]);
    expect(r.warnings[0]).toBe(SAME_DAY_MOVE_MESSAGE);
    expect(r.warnings).toHaveLength(2);
  });
  it("a move onto tomorrow: no same-day warning", () => {
    const r = moveReview({ ...BASE, newDeliveryDate: "2026-12-11" });
    expect(r.warnings).toEqual([]);
    expect(r.changes[0]).toBe("Delivery: Mon, Dec 14 → Fri, Dec 11");
  });
  it("the plain case: both dates, rental kept, customer told, price unchanged, no warnings", () => {
    expect(moveReview(BASE)).toEqual({
      changes: [
        "Delivery: Mon, Dec 14 → Thu, Dec 17",
        "Pickup: Sat, Dec 19 → Tue, Dec 22 (5-day rental kept)",
        "The customer gets an email with the new dates, and a text if they agreed to texts.",
        "Price and payment don't change.",
      ],
      warnings: [],
    });
  });
  it("driver, unit, notify off, pay link, invoice", () => {
    const r = moveReview({ ...BASE, hasDriver: true, driverName: null, unitNumber: "20-3", notify: false, livePayLink: true, invoiceId: "1042" });
    expect(r.changes).toEqual([
      "Delivery: Mon, Dec 14 → Thu, Dec 17",
      "Pickup: Sat, Dec 19 → Tue, Dec 22 (5-day rental kept)",
      "The assigned driver will be removed from the delivery job. It goes back to Unassigned in Dispatch.",
      "Unit 20-3 will be released back to the yard.",
      "The customer won't be told: Notify the customer is off.",
      "Price and payment don't change.",
    ]);
    expect(r.warnings).toEqual([
      "A pay link is live. It stays live, and the pay page and its reminders will show the new dates, but the texts and emails already sent show the old delivery date.",
      "QuickBooks invoice 1042 is not changed: its text still shows the old delivery date (Mon, Dec 14).",
    ]);
  });
});
