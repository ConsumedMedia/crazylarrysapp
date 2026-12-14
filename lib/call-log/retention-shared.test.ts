/** Unit test — the retention rules the app shares with the database. Pure. */
import { describe, it, expect } from "vitest";
import { effectiveRetentionDays, isPastRetention, isValidRetentionDays } from "./retention-shared";

describe("retention days", () => {
  it("valid: whole numbers 30 to 730", () => {
    for (const v of [30, 31, 180, 729, 730]) expect(isValidRetentionDays(v)).toBe(true);
    for (const v of [29, 731, 0, -30, 90.5, NaN, Infinity, "180", null, undefined]) expect(isValidRetentionDays(v)).toBe(false);
  });

  it("effective: the value when valid, else 180 (as the database falls back)", () => {
    expect(effectiveRetentionDays(45)).toBe(45);
    expect(effectiveRetentionDays(730)).toBe(730);
    for (const v of [29, 731, null, undefined, "90", 90.5]) expect(effectiveRetentionDays(v)).toBe(180);
  });
});

describe("past retention", () => {
  it("only an explicit false means within retention; anything else counts as past", () => {
    expect(isPastRetention(false)).toBe(false);
    for (const v of [true, null, undefined, "false", 0, {}]) expect(isPastRetention(v)).toBe(true);
  });
});
