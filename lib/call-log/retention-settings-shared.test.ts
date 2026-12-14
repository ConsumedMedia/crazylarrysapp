/** Unit test — Settings → Call transcripts: parsing, the daily run's Eastern time, the review wording. Pure. */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  DAILY_CRON_UTC_HOUR,
  nextDailyRun,
  nextDailyRunText,
  parseRetentionForm,
  RANGE_ERROR,
  reviewLines,
} from "./retention-settings-shared";

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

describe("parseRetentionForm", () => {
  it("whole numbers 30 to 730, with the value the page showed", () => {
    expect(parseRetentionForm(fd({ days: "60", expected: "180" }))).toEqual({ ok: true, days: 60, expected: 180 });
    expect(parseRetentionForm(fd({ days: " 730 ", expected: "30" }))).toEqual({ ok: true, days: 730, expected: 30 });
  });
  it("anything else is refused with the range message", () => {
    for (const days of ["29", "731", "0", "-60", "60.5", "60.", "60.0", "6e1", "", "abc", "99999"]) {
      expect(parseRetentionForm(fd({ days, expected: "180" }))).toEqual({ ok: false, error: RANGE_ERROR });
    }
    expect(RANGE_ERROR).toBe("Enter a whole number of days from 30 to 730.");
  });
  it("a missing or invalid shown value: reload", () => {
    for (const expected of ["", "29", "x"]) {
      expect(parseRetentionForm(fd({ days: "60", expected }))).toEqual({ ok: false, error: "The page is out of date. Reload it and try again." });
    }
  });
});

describe("the daily run in Eastern time", () => {
  it("matches vercel.json: /api/cron/daily at 0 12 * * *", () => {
    const v = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../vercel.json"), "utf8")) as { crons: Array<{ path: string; schedule: string }> };
    expect(v.crons.find((c) => c.path === "/api/cron/daily")?.schedule).toBe(`0 ${DAILY_CRON_UTC_HOUR} * * *`);
  });

  it("winter (EST, UTC−5): 12:00 UTC is 7:00 AM Eastern", () => {
    expect(nextDailyRunText(new Date("2027-01-15T10:00:00Z"))).toBe("Jan 15, 7:00 AM Eastern");
  });

  it("summer (EDT, UTC−4): 12:00 UTC is 8:00 AM Eastern", () => {
    expect(nextDailyRunText(new Date("2027-07-15T10:00:00Z"))).toBe("Jul 15, 8:00 AM Eastern");
  });

  it("the days the clocks change", () => {
    expect(nextDailyRunText(new Date("2027-03-14T05:00:00Z"))).toBe("Mar 14, 8:00 AM Eastern"); // spring forward, 2 AM that morning
    expect(nextDailyRunText(new Date("2027-11-07T05:00:00Z"))).toBe("Nov 7, 7:00 AM Eastern"); // fall back
  });

  it("at or after 12:00 UTC the next run is tomorrow", () => {
    expect(nextDailyRun(new Date("2026-12-11T11:59:59Z")).toISOString()).toBe("2026-12-11T12:00:00.000Z");
    expect(nextDailyRun(new Date("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-12T12:00:00.000Z");
    expect(nextDailyRunText(new Date("2026-12-31T23:30:00Z"))).toBe("Jan 1, 7:00 AM Eastern");
  });
});

describe("review wording", () => {
  const base = { nextRun: "Dec 12, 7:00 AM Eastern" };
  it("shortening, removal on: count, when, and that it can't be undone", () => {
    expect(reviewLines({ ...base, from: 180, to: 60, due: 42, removalOn: true })).toEqual([
      "Shortening from 180 to 60 days.",
      "42 calls have transcript text older than 60 days.",
      "It will be removed at the next daily run (Dec 12, 7:00 AM Eastern). Removed text can't be brought back.",
    ]);
  });
  it("shortening, removal off: nothing removed now, but it would be at the first run", () => {
    expect(reviewLines({ ...base, from: 180, to: 60, due: 1, removalOn: false })).toEqual([
      "Shortening from 180 to 60 days.",
      "1 call has transcript text older than 60 days.",
      "Automatic removal is off, so nothing is removed now. If it is switched on, this text is removed at its first run, and it can't be brought back.",
    ]);
  });
  it("lengthening says removed text doesn't come back", () => {
    expect(reviewLines({ ...base, from: 60, to: 365, due: 0, removalOn: true })).toEqual([
      "Lengthening from 60 to 365 days. Transcripts already removed don't come back.",
      "No call has transcript text older than 365 days right now.",
    ]);
  });
});
